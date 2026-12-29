#!/usr/bin/env node
/**
 * shared/utils.mjs — 全脚本共用底座
 *
 * 三条不可违背的约束（来自设计方案 §4.2 与 §M0 实现约束）：
 *   1. 默认不用 shell：spawn(command, argsArray, { shell: false })；仅 Windows 的
 *      .cmd/.bat 包装器经 ComSpec 启动（这是 Node/Windows 的硬限制）。
 *      Windows 上 .sh 不可用，且 shell 会引入引号转义与 PATH 展开的平台差异。
 *   2. 一切结论带 evidence：每个判定必须留下可复核的原始证据
 *      （实际执行的命令 / 原始输出片段 / 读到的文件路径与取值），
 *      不允许只给 true/false。
 *   3. 输出结构化 JSON：人读文本无法被下游消费，也无法在验收时逐条复核。
 *
 * 本文件不依赖任何第三方包，Node >= 22 可直接运行。
 */

import { spawn, spawnSync } from 'node:child_process';
import { readFile, writeFile, mkdir, stat, readdir, access } from 'node:fs/promises';
import { constants as FS, accessSync, realpathSync, mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, lstatSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

// ─────────────────────────────────────────────────────────────
// 常量
// ─────────────────────────────────────────────────────────────

/** 单条外部命令的默认超时。环境探针里有 DeviceManager 之类会卡住的命令。 */
export const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * $SHELL 是否可用于派生命令（存在 + 绝对路径 + 可执行位）。
 *
 * 为什么要专门判这个：hvigor 的 ohpm install 不是直接 spawn('ohpm')，而是
 * `spawnSync(process.env.SHELL, ['-c', 'ohpm i --all --target_path ...'])`
 * （hvigor-ohos-plugin/src/utils/run-command-util.js）。SHELL 指向一个**不可执行**
 * 的路径时，spawnSync 返回 status=null，hvigor 只会打印
 * `00306053 Specification Limit Violation / ohpm install failed`，
 * 看不出任何与 SHELL 相关的线索 —— 实测在 HarmonyOS PC 上，
 * SHELL 被设成 App 沙箱内的 bash 绝对路径（普通进程不可执行），
 * 于是所有 `flutter build hap` 都停在 ohpm install，而手工执行同一条 ohpm 命令却成功。
 */
export function isUsableShell(shellPath) {
  if (typeof shellPath !== 'string' || shellPath.length === 0) return false;
  if (!path.isAbsolute(shellPath)) return false;
  try {
    const st = realpathSync(shellPath);
    accessSync(st, FS.X_OK);
  } catch {
    return false;
  }
  // ★ 只有"存在 + 可执行位"不够：HarmonyOS PC 上 $SHELL 指向 App 包内的 bash，
  //   文件属性完全正常，但普通进程执行它直接 126（exec 失败）。
  //   判据必须是"真的能跑起来"，否则这条检查会把它判 pass，而构建照样挂。
  try {
    const r = spawnSync(shellPath, ['-c', 'exit 0'], { timeout: 3000, stdio: 'ignore' });
    return r.status === 0;
  } catch {
    return false;
  }
}

const BUNDLE_NAME_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*$/;

/**
 * bundleName 会进入设备侧 `aa force-stop <bundle>` / `bm dump -n <bundle>` /
 * `pidof <bundle>` 等 shell 命令串（CWE-78）。只放行合法包名字符。
 */
export function assertBundleName(value, label = 'bundleName') {
  const text = String(value ?? '');
  if (!BUNDLE_NAME_RE.test(text)) {
    throw new Error(label + ' 不合法（只允许 [A-Za-z][A-Za-z0-9_]* 的域名段）：' + JSON.stringify(text));
  }
  return text;
}

const FAULTLOG_NAME_RE = /^[A-Za-z0-9._-]+$/;

/**
 * faultlogger 目录里的文件名会拼进 `cat /data/log/faultlog/faultlogger/<name>`。
 * 只允许文件名安全字符，并拒绝 `.` / `..` / 路径穿越（CWE-22 / CWE-78）。
 */
export function assertFaultLogName(value) {
  const text = String(value ?? '');
  if (!FAULTLOG_NAME_RE.test(text) || text === '.' || text === '..' || text.includes('..')) {
    throw new Error('faultlog 文件名不合法：' + JSON.stringify(text));
  }
  return text;
}

/**
 * 命令参数白名单：任何要进入 Windows ComSpec 命令行串的值都必须先过这里。
 *
 * ★ 根因（实测）：cmd.exe 不把 \" 当作转义引号。commandInvocation() 的 quote()
 *   把 " 换成 \" 之后，" 仍会提前闭合引号区，其后的 & / | 变成命令分隔符。
 *   光在 quote() 里加转义救不了 cmd.exe 的这套语义，所以改为在拼接前拒绝。
 */
export function assertSafeCommandArg(value, label = 'arg') {
  const text = String(value ?? '');
  const hit = [
    ['"', '双引号会提前闭合 cmd 引号区'],
    ['&', 'cmd 命令分隔符'],
    ['|', 'cmd 管道符'],
    ['^', 'cmd 转义符'],
    ['%', 'cmd 变量展开符'],
    ['\r', '回车'],
    ['\n', '换行'],
  ].find(([ch]) => text.includes(ch));
  if (hit) throw new Error('不安全的 ' + label + '（含' + hit[1] + '）：' + JSON.stringify(text));
  return text;
}

/** target 是否落在 root 内（resolve 后比较，root 自身不算「内」）。 */
export function isPathInside(rootDir, target) {
  const root = path.resolve(String(rootDir));
  const abs = path.resolve(String(target));
  const rel = path.relative(root, abs);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 安全写文件（CWE-59 / CWE-22）：写入前逐级 lstat，任何一级是符号链接都拒绝；
 * 给了 root 时还要求 resolve/realpath 后仍落在 root 内，避免 writeFile 跟随链接
 * 把内容写到工程外。返回实际写入的绝对路径。
 */
export async function safeWriteFile(filePath, data, { root = null, encoding = 'utf8' } = {}) {
  const target = path.resolve(String(filePath));
  const base = root ? path.resolve(String(root)) : null;
  if (base && !isPathInside(base, target)) {
    throw new Error('写入目标逃出允许的根目录：' + target);
  }
  const chain = [];
  let cursor = target;
  while (true) {
    chain.push(cursor);
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    if (base && parent === base) { chain.push(base); break; }
    cursor = parent;
  }
  for (const p of chain.reverse()) {
    let st = null;
    try { st = lstatSync(p); } catch { continue; } // 尚不存在：由 mkdir/writeFile 创建
    if (st.isSymbolicLink()) throw new Error('拒绝写入符号链接路径：' + p);
  }
  await mkdir(path.dirname(target), { recursive: true });
  if (base) {
    const realBase = realpathSync(base);
    const realParent = realpathSync(path.dirname(target));
    const rel = path.relative(realBase, realParent);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error('写入目标经 realpath 后逃出根目录：' + realParent);
    }
  }
  await writeFile(target, data, { encoding });
  return target;
}

// 这些变量进子进程是运行必需的，即使名字像密钥也不剥。
const PROTECTED_ENV_KEYS = new Set([
  'path', 'home', 'comspec', 'shell', 'user', 'username', 'userprofile',
  'temp', 'tmp', 'systemroot', 'windir', 'pathext', 'lang', 'term', 'pwd', 'comspec',
]);
// 名字里出现这些片段的变量默认不进子进程（CWE-200）。
const SENSITIVE_ENV_RE = /(password|passphrase|token|secret|credential|api[_-]?key|private[_-]?key|_key$)/i;

/**
 * 默认剥离敏感环境变量，避免不可信工程的构建脚本（hvigorfile.ts / build_runner）
 * 读到签名密码、CI token、云密钥。确需下发时用 allowKeys 显式点名。
 *
 * @returns {{env: Record<string,string>, removed: string[]}}
 */
export function redactEnv(base = process.env, { allowKeys = [] } = {}) {
  const allow = new Set((allowKeys ?? []).map((k) => String(k)));
  const env = {};
  const removed = [];
  for (const [key, value] of Object.entries(base ?? {})) {
    if (value == null) continue;
    const protectedKey = PROTECTED_ENV_KEYS.has(key.toLowerCase());
    if (!protectedKey && !allow.has(key) && SENSITIVE_ENV_RE.test(key)) {
      removed.push(key);
      continue;
    }
    env[key] = value;
  }
  return { env, removed };
}

/**
 * Windows 的 `.cmd` / `.bat` 不是 PE 可执行文件，Node 的 `spawn(command, args,
 * { shell: false })` 会以 EINVAL 拒绝。这里只对这两类包装器使用系统
 * `ComSpec`，普通 `.exe` / POSIX 可执行文件仍直接 spawn，避免把任意命令
 * 重新交给 shell 解释。参数必须逐项过 assertSafeCommandArg 白名单后再拼接。
 */
function commandInvocation(command, args, env) {
  const isWindowsBatch = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(command);
  if (!isWindowsBatch) return { command, args, windowsVerbatimArguments: false };
  const comspec = env.ComSpec || process.env.ComSpec || 'cmd.exe';
  // 让 `%~dp0` 指向包装器自身；直接 `cmd /c ""npm.cmd" ..."` 时，
  // npm.cmd 的 %~dp0 会退化成当前 cwd，进而去 cwd/node_modules 找 npm。
  let launch = command;
  if (!path.isAbsolute(launch)) {
    const found = spawnSync('where.exe', [launch], { encoding: 'utf8', windowsHide: true });
    const first = found.status === 0 ? found.stdout.split(/\r?\n/).map((x) => x.trim()).find(Boolean) : null;
    if (first) launch = first;
  }
  const quote = (value) => {
    const escaped = String(value)
      .replace(/\^/g, '^^')
      .replace(/%/g, '^%')
      .replace(/"/g, '\\"');
    return `"${escaped}"`;
  };
  // ★ 逐项过白名单：不安全就不拼命令串，返回 error 交给 run() 报结构化失败。
  try {
    for (const value of [launch, ...args]) assertSafeCommandArg(value);
  } catch (err) {
    return { error: err.message };
  }
  const line = [launch, ...args].map(quote).join(' ');
  return {
    command: comspec,
    args: ['/d', '/s', '/c', `"${line}"`],
    windowsVerbatimArguments: true,
  };
}

/**
 * 归一化 $SHELL，返回可复核的修复记录（不修改入参以外的状态）。
 *
 * 只在 POSIX 且当前 SHELL 不可执行时动手；Windows 用 ComSpec，不参与该判定。
 * 回退顺序固定为 /bin/sh → /usr/bin/sh，都不可用时返回 changed=false，
 * 由调用方把原因写进报告（不静默吞掉）。
 */
export function normalizeShellEnv(env = process.env) {
  if (process.platform === 'win32') {
    return { changed: false, shell: env.ComSpec ?? process.env.ComSpec ?? null, reason: 'win32 由 ComSpec 接管，不判 SHELL' };
  }
  const previous = env.SHELL ?? null;
  if (isUsableShell(previous)) {
    return { changed: false, shell: previous, reason: '$SHELL 可执行' };
  }
  const fallback = ['/bin/sh', '/usr/bin/sh'].find(isUsableShell) ?? null;
  if (!fallback) {
    return { changed: false, shell: previous, reason: '未找到可执行的回退 shell（/bin/sh、/usr/bin/sh 均不可用）' };
  }
  env.SHELL = fallback;
  return {
    changed: true,
    shell: fallback,
    previous,
    reason: 'hvigor 用 $SHELL -c 派生 ohpm install；原值不可执行会让构建停在 00306053',
  };
}

/** 全流程唯一事实源文件名，散落各处以常量引用，避免拼写漂移。 */
export const ARTIFACTS = {
  doctor: 'doctor.json',
  projectGraph: 'project-graph.json',
  triage: 'triage.json',
  migrationPlan: 'migration-plan.json',
  nativeSurface: 'native-surface.json',
  apiIndex: 'api-index',
  // 阶段 3
  bridgeManifest: 'bridge-manifest.json',
  // 消费侧审计（第三方适配包 Pigeon 注册完整性）
  pluginAudit: 'plugin-audit.json',
  // 阶段 4
  build: 'build.json',
  buildResult: 'build-artifacts.json',
  errorReport: 'error-report.json',
  verification: 'verification-report.json',
  evalReport: 'eval-report.json',
  buildLog: 'build-log',
};

/** 平台三元组，与 Node 的 process.platform 对齐，另外区分模拟器需求（见 env-matrix）。 */
export function probePlatform() {
  const platform = process.platform; // darwin | linux | win32 | openharmony
  const arch = process.arch;         // arm64 | x64
  return {
    platform,
    arch,
    isMac: platform === 'darwin',
    isWin: platform === 'win32',
    isLinux: platform === 'linux',
    // ★ HarmonyOS PC（2in1）本身即目标设备：flutter devices 会报 ohos-local，
    //   构建产物直接装在宿主上跑。这类主机**不需要模拟器**，不能因为
    //   "官方模拟器不支持 openharmony" 就把 Gate 1 判死（实测本机 API 26 2in1）。
    isOhosHost: platform === 'openharmony',
    nativeDeviceHost: platform === 'openharmony' && (arch === 'arm64' || arch === 'x64'),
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

/**
 * 主机形态判定 —— 把"能不能跑起目标设备"与"能不能开官方模拟器"分开。
 *
 * 四种模式：
 *   native-ohos  HarmonyOS 本机（2in1/PC 等）：宿主就是设备，无需模拟器
 *   emulator     官方模拟器可用：macOS arm64 / Windows x64
 *   cross-build  Linux x64：可交叉构建 HAP（已实测），但无官方模拟器；
 *                设备验证需连接真机或第三方设备
 *   unsupported  其余组合（Linux arm64、macOS x86、Windows arm64…）：未验证
 *
 * 为什么必须分开：旧实现把 `emulatorSupported` 当作 Gate 1 的唯一判据，
 * 在 HarmonyOS PC 上恒为 false → 明明 `flutter build hap` + 本机装机都成功，
 * Gate 1 却被判死。这是把"工具链的部署方式"误当成"平台的运行能力"。
 *
 * ★ Linux 不能因为「没有官方模拟器」就判死：实测 Linux x64 可以
 *   `flutter create --platforms ohos` + `flutter build hap --debug` 成功出包。
 *   交叉构建能力与模拟器可用性是两条并列路径，Linux 只缺后者。
 *
 * @param {{platform:string, arch:string}} p
 * @returns {{mode:'native-ohos'|'emulator'|'cross-build'|'unsupported', ok:boolean, critical:boolean}}
 */
export function classifyHost({ platform, arch } = {}) {
  if (platform === 'openharmony' && (arch === 'arm64' || arch === 'x64')) {
    return { mode: 'native-ohos', ok: true, critical: false };
  }
  if ((platform === 'darwin' && arch === 'arm64') || (platform === 'win32' && arch === 'x64')) {
    return { mode: 'emulator', ok: true, critical: false };
  }
  // ★ 仅放行已实测的 Linux x64。Linux arm64 尚未验证，继续保持 unsupported，
  //   不把「看起来应该能」写成结论（AGENTS.md：没有实测过的不许写成支持）。
  if (platform === 'linux' && arch === 'x64') {
    return { mode: 'cross-build', ok: true, critical: false };
  }
  return { mode: 'unsupported', ok: false, critical: true };
}

// ─────────────────────────────────────────────────────────────
// 命令执行（默认不用 shell；Windows 包装器受控分流）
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
 * @param {'utf8'|'buffer'} [opts.encoding] 默认 utf8；openssl DER 等二进制输出用 buffer
 * @returns {Promise<{ok:boolean, command:string, argv:string[], code:number|null, signal:string|null,
 *                    stdout:string|Buffer, stderr:string|Buffer, durationMs:number, timedOut:boolean,
 *                    spawnError:string|null}>}
 */
export async function run(command, args = [], opts = {}) {
  const {
    cwd = process.cwd(),
    timeoutMs = DEFAULT_TIMEOUT_MS,
    env = {},
    // ★ 默认剥离敏感 env（CWE-200）；确需下发的键在调用点显式点名。
    allowEnvKeys = [],
    stdin = null,
    encoding = 'utf8',
    // abortOn：命中即杀进程组。给「会打开浏览器等人工登录」的交互式命令用，
    // 否则它们既没有输出也不会退出，只能等满 15 分钟构建预算。
    abortOn = null,
  } = opts;

  const argv = [...args];
  const started = Date.now();

  // ★ 命令与参数先过 ComSpec 白名单（仅 Windows 批处理包装器受影响）：
  //   不安全时返回结构化失败，不抛异常、不把未校验内容拼进 cmd 语句。
  const mergedEnv = redactEnv({ ...process.env, ...env }, { allowKeys: allowEnvKeys }).env;
  const invocation = commandInvocation(command, argv, mergedEnv);
  if (invocation.error) {
    return {
      ok: false,
      command,
      argv,
      code: null,
      signal: null,
      stdout: '',
      stderr: '',
      durationMs: Date.now() - started,
      timedOut: false,
      aborted: false,
      abortReason: null,
      spawnError: 'unsafe-arg: ' + invocation.error,
    };
  }

  return await new Promise((resolve) => {
    const stdoutChunks = [];
    const stderrChunks = [];
    let timedOut = false;
    let abortedBy = null;
    let settled = false;

    // ★ detached 是必需的，不是可选项（这是被一次真实挂起推翻的）：
    //   超时时只 `child.kill()` 杀掉的是**直接子进程**。而 `flutter` 是个 shell wrapper，
    //   真正干活的是它派生出来的 dart 进程。父进程被杀后 dart 变孤儿**继续运行**，
    //   stdout/stderr 管道仍被它持有 → 'close' 事件永远不触发 → Promise 永不 resolve。
    //   表现为：设了 120s 超时，脚本实际挂 10 分钟以上，且没有任何日志。
    //   置 detached 让子进程自成进程组，超时时可以用负 pid 一次性干掉整组。
    //
    // Windows 的 .cmd/.bat 必须经 ComSpec 才能启动；这里只对包装器做平台必需
    // 的分流，参数仍逐项构造，不拼接调用方提供的整条命令语句。
    // ★ spawn 有两种失败形态（issue #10）：
    //   ① 命令找不到且 PATH 正常 → 异步 `error` 事件（下面的 child.on('error') 处理）；
    //   ② PATH 遍历碰到非目录项（ENOTDIR）→ **同步 throw**，会穿透 Promise executor，
    //      进程直接崩溃，既拿不到 spawnError 也走不到 error 事件。
    //   这里必须单独兜住同步异常。finish/timer 在其后才定义（TDZ），不能调用 finish，
    //   直接 resolve 同形状的结构化失败（此时不可能有输出）。
    let child;
    try {
      child = spawn(invocation.command, invocation.args, {
        cwd,
        shell: false,
        env: mergedEnv,
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      resolve({
        ok: false,
        command,
        argv,
        code: null,
        signal: null,
        stdout: '',
        stderr: '',
        durationMs: Date.now() - started,
        timedOut: false,
        aborted: false,
        abortReason: null,
        spawnError: `${error.code || 'spawn'}: ${error.message}`,
      });
      return;
    }

    /** 杀掉整棵进程树。先试进程树，失败再退回单进程。 */
    const killTree = (sig) => {
      if (process.platform === 'win32' && child.pid) {
        // cmd.exe → npm.cmd/flutter.bat → node/dart 是多层进程；只杀 cmd.exe
        // 会留下仍持有 stdout 管道的后代。taskkill /T 是 Windows 原生树杀。
        try {
          spawn('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          }).unref();
          return;
        } catch { /* 退回 child.kill */ }
      }
      try {
        if (process.platform !== 'win32' && child.pid) {
          // 负 pid = 整个进程组（含 flutter wrapper 派生出的 dart）
          process.kill(-child.pid, sig);
          return;
        }
      } catch { /* 组不存在，退回单进程 */ }
      try { child.kill(sig); } catch { /* 已退出则忽略 */ }
    };

    // finish 必须在 timer 之前定义：timer 的回调里要调用它，
    // 而 const 有 TDZ，写在后面会在超时时抛 ReferenceError（比挂起更难查）。
    const finish = (code, signal, spawnError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: !spawnError && !timedOut && !abortedBy && code === 0,
        command,
        argv,
        code: code ?? null,
        signal: signal ?? null,
        stdout: encoding === 'buffer' ? Buffer.concat(stdoutChunks) : Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: encoding === 'buffer' ? Buffer.concat(stderrChunks) : Buffer.concat(stderrChunks).toString('utf8'),
        durationMs: Date.now() - started,
        timedOut,
        aborted: Boolean(abortedBy),
        abortReason: abortedBy,
        spawnError: spawnError ?? null,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree('SIGKILL');
      // 兜底：即便 kill 没生效，也不能让 Promise 永远挂着。
      // 这里主动 resolve，把已经收集到的输出交出去 —— 超时也是有价值的证据。
      setTimeout(() => {
        if (!settled) finish(null, 'SIGKILL', null);
      }, 2000).unref?.();
    }, timeoutMs);

    const checkAbort = () => {
      if (!abortOn || abortedBy) return;
      const out = Buffer.concat(stdoutChunks).toString('utf8');
      const err = Buffer.concat(stderrChunks).toString('utf8');
      const m = `${out}\n${err}`.match(abortOn);
      if (m) {
        abortedBy = m[0];
        killTree('SIGKILL');
      }
    };
    child.stdout?.on('data', (d) => { stdoutChunks.push(Buffer.from(d)); checkAbort(); });
    child.stderr?.on('data', (d) => { stderrChunks.push(Buffer.from(d)); checkAbort(); });

    if (stdin != null) {
      try { child.stdin?.end(stdin); } catch { /* 管道已关闭 */ }
    }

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

/** 只保留后端能校验的条件名。空条件不能凭一条 PASS 和 assert 轨迹确认原能力或降级。 */
export function capabilityFields({ capability, steps }, backend) {
  if (!capability) return {};
  const text = (value) => typeof value === 'string' && value.trim().length > 0;
  const valid = ([key, value]) => {
    if (key === 'nodeCountMin') return Number.isInteger(value) && value > 0;
    if (key === 'textExists' || key === 'textNotExists') {
      return Array.isArray(value) && value.length > 0 && value.every(text);
    }
    return text(value) && (key === 'textContains'
      || (backend !== 'app' && ['typeExists', 'inputValueContains'].includes(key))
      || (backend === 'uitest' && key === 'typeNotExists'));
  };
  const keys = new Set();
  for (const step of Array.isArray(steps) ? steps : []) {
    if (step?.action !== 'assert') continue;
    const conditions = Object.entries(step.expect ?? {});
    if (!conditions.length || !conditions.every(valid)) return { capability, expectKeys: [] };
    for (const [key] of conditions) keys.add(key);
  }
  return { capability, expectKeys: [...keys] };
}

// ─────────────────────────────────────────────────────────────
// 目录文件锁探测（flutter 的 SwiftPM 锁依赖 flock）
// ─────────────────────────────────────────────────────────────

/**
 * 用于探测的 Dart 源码（内联，逐字节确定；不运行时读外部文件）。
 *
 * 三种结局分开报：
 *   LOCK_OK          —— flock 可用
 *   LOCK_UNSUPPORTED —— 平台层面不支持（flutter 自己会跳过加锁，不算故障）
 *   LOCK_FAIL        —— 其余 FileSystemException（errno 13/37 等）—— flutter 会**无限重试**
 */
const LOCK_PROBE_SRC = `import 'dart:io';
void main(List<String> args) {
  final f = File(args[0]);
  f.parent.createSync(recursive: true);
  RandomAccessFile? raf;
  try {
    raf = f.openSync(mode: FileMode.write);
    raf.lockSync();
    stdout.writeln('LOCK_OK ' + f.path);
  } on UnsupportedError catch (e) {
    stdout.writeln('LOCK_UNSUPPORTED ' + f.path + ' :: ' + e.toString());
  } on UnimplementedError catch (e) {
    stdout.writeln('LOCK_UNSUPPORTED ' + f.path + ' :: ' + e.toString());
  } catch (e) {
    stdout.writeln('LOCK_FAIL ' + f.path + ' :: ' + e.toString());
  } finally {
    try { raf?.closeSync(); } catch (_) {}
  }
}
`;

/**
 * 解析锁探测输出。
 *
 * 三态必须分开（负向样本：把 UNSUPPORTED 当故障会让不支持锁的平台被误伤；
 * 把 FAIL 当 UNSUPPORTED 会让 HarmonyOS PC 上的 /tmp 一路挂到天荒地老）。
 * 返回 { kind: 'ok'|'unsupported'|'fail'|'unknown' }。
 */
export function judgeLockProbeOutput(text) {
  const t = String(text ?? '');
  if (/LOCK_OK/.test(t)) return { kind: 'ok' };
  if (/LOCK_UNSUPPORTED/.test(t)) return { kind: 'unsupported' };
  if (/LOCK_FAIL/.test(t)) return { kind: 'fail' };
  return { kind: 'unknown' };
}

/**
 * 探测某个目录能否对文件加 flock。
 *
 * 为什么这条必须实测、不能按平台判断（HarmonyOS PC 实测）：
 *   `/tmp`（hmfs）上 `lockSync()` 返回 FileSystemException errno=13，
 *   而 flutter_tools 的 `runLocked()` 在 FileSystemException 上**每 50ms 重试、永不超时**。
 *   于是 `flutter pub get` / `build hap` 会永久挂起在
 *   "Waiting for another flutter command to release the Swift Package Manager lock..."，
 *   CPU 0%、无报错，看起来像网络问题，实则是工程所在卷不支持文件锁。
 *   `UnsupportedError` 分支 flutter 会跳过加锁继续跑，所以**只有 FileSystemException 才是故障**。
 *
 * @param {object} opts { dartBin, dir }
 * @returns {Promise<{ok: boolean|null, detail: string, evidence: string}>}
 *          ok=null 表示无 dart 可执行文件、探测不了（调用方不要据此判失败）
 */
export async function probeFileLock({ dartBin, dir } = {}) {
  if (!dartBin || !(await isFile(dartBin))) {
    return { ok: null, detail: '找不到 dart 可执行文件，跳过文件锁探测（不等于通过）', evidence: `dartBin=${dartBin ?? '(null)'}` };
  }
  await ensureDir(dir);
  const probeSrc = path.join(dir, '.foh-lock-probe.dart');
  const probeLock = path.join(dir, '.foh-lock-probe.lock');
  const { writeFile, unlink } = await import('node:fs/promises');
  await writeFile(probeSrc, LOCK_PROBE_SRC, 'utf8');
  let r;
  try {
    r = await run(dartBin, [probeSrc, probeLock], { cwd: dir, timeoutMs: 60_000 });
  } finally {
    for (const f of [probeSrc, probeLock]) {
      try { await unlink(f); } catch { /* 本来就没了 */ }
    }
  }
  const text = `${r.stdout ?? ''}\n${r.stderr ?? ''}`.trim();
  const evidence = [
    `$ dart ${probeSrc} ${probeLock}`,
    `exit=${r.code}${r.timedOut ? ' (timeout)' : ''}`,
    headLines(text, 6),
  ].filter(Boolean).join('\n');
  const verdict = judgeLockProbeOutput(text);
  if (verdict.kind === 'ok') {
    return { ok: true, detail: '目录支持 flock', evidence };
  }
  if (verdict.kind === 'unsupported') {
    return {
      ok: true,
      detail: '平台不支持文件锁，flutter 会跳过该锁（UnsupportedError 分支），不阻塞构建',
      evidence,
    };
  }
  if (verdict.kind === 'fail') {
    return {
      ok: false,
      detail: '目录不支持 flock（lockSync 抛 FileSystemException）—— flutter 的 SwiftPM 锁会每 50ms 重试且永不超时，'
        + 'pub get / build hap 会永久挂起。把工程放到支持文件锁的卷（如用户主目录下的 projects/），不要放在 /tmp 这类受限挂载点。',
      evidence,
    };
  }
  return { ok: null, detail: '探测输出无法判定（既无 LOCK_OK 也无 LOCK_FAIL）', evidence };
}

// ─────────────────────────────────────────────────────────────
// 设备锁屏（HarmonyOS PC 真机）
// ─────────────────────────────────────────────────────────────

/**
 * 解析 `hidumper -s WindowManagerService -a '-a'` 的窗口表，判断设备是否**真的**锁屏。
 *
 * 【真机】HarmonyOS PC（API 26）解锁态下仍会列出预分配的隐藏锁屏窗口：
 *   SCBScreenLock13      0  4490  18  2110 1 0  -1  0  ...
 *   SCBScreenLockWifiPan 0  4490  19  2127 1 0  -1  0  ...
 * ZOrd = -1 表示不参与合成（不可见）。只有 ZOrd >= 0 的锁屏窗口才算锁屏，
 * 按「窗口名出现」判会把正常设备一律误判成锁屏。
 *
 * 表头列序：WindowName DisplayId Pid WinId Type Mode Flag ZOrd Orientation（ZOrd 第 8 列）。
 *
 * @param {string} output hidumper 原始输出
 * @returns {{locked:boolean, found:number, visible:string[], hidden:string[]}}
 */
export function parseScreenLockDump(output) {
  const rows = [];
  for (const line of String(output ?? '').split(/\r?\n/)) {
    const cells = line.trim().split(/\s+/);
    if (cells.length < 9) continue;
    if (!/screenlock/i.test(cells[0])) continue;
    const zord = Number(cells[7]);
    if (!Number.isFinite(zord)) continue;
    rows.push({ name: cells[0], zord, visible: zord >= 0 });
  }
  const visible = rows.filter((r) => r.visible);
  return {
    locked: visible.length > 0,
    found: rows.length,
    visible: visible.map((r) => r.name + ':zord=' + r.zord),
    hidden: rows.filter((r) => !r.visible).map((r) => r.name + ':zord=' + r.zord),
  };
}

/** 锁屏探测的 hdc 参数（无设备依赖，便于负向单测）。 */
export function screenLockProbeArgs() {
  return ['shell', "hidumper -s WindowManagerService -a '-a'"];
}

/** 解锁按键的 hdc 参数：2054 = Enter（HarmonyOS 无密码锁屏回车即解锁）。 */
export function screenUnlockArgs(keyEvent = 2054) {
  const n = Number(keyEvent);
  if (!Number.isInteger(n) || n <= 0) throw new Error('keyEvent 必须是正整数');
  return ['shell', `uitest uiInput keyEvent ${n}`];
}

/**
 * 锁屏则按回车解锁并复核；**未锁屏时不发任何按键**（避免误触前台应用）。
 *
 * 为什么要做（【真机】l1_patterns）：构建 4–6 分钟期间 PC 自动锁屏，
 * `power-shell wakeup` 只点亮锁屏界面，App 起不到前台，e2e 被判 screen-locked。
 * 解锁后必须**再读一次窗口表**确认 ZOrd 变回 -1，不能只看按键 rc=0 ——
 * 有密码/有安全策略时按键也会返回 "No Error"，但设备仍然锁着。
 *
 * @param {{hdc?:string, device?:string, run?:Function, keyEvent?:number,
 *          maxAttempts?:number, timeoutMs?:number}} opts
 * @returns {Promise<{status:string, reason?:string, attempts:Array, first?:object, last?:object}>}
 */
export async function unlockDeviceIfLocked({
  hdc, device, run: runFn, keyEvent = 2054, maxAttempts = 2, timeoutMs = 30_000,
} = {}) {
  const exec = runFn ?? run;
  if (!hdc || typeof exec !== 'function') return { status: 'skipped', reason: 'no-hdc', attempts: [] };
  const target = device ? ['-t', String(device)] : [];
  const probe = async () => {
    const r = await exec(hdc, [...target, ...screenLockProbeArgs()], { timeoutMs });
    const parsed = parseScreenLockDump((r.stdout ?? '') + (r.stderr ?? ''));
    return { ...parsed, code: r.code ?? null };
  };
  const first = await probe();
  if (!first.locked) return { status: 'unlocked', attempts: [], first, last: first };
  const attempts = [];
  let last = first;
  const tries = Math.max(1, Number(maxAttempts) || 1);
  for (let i = 0; i < tries; i += 1) {
    const u = await exec(hdc, [...target, ...screenUnlockArgs(keyEvent)], { timeoutMs });
    last = await probe();
    attempts.push({
      attempt: i + 1,
      keyEvent: Number(keyEvent),
      code: u.code ?? null,
      output: String(u.stdout ?? u.stderr ?? '').trim().slice(0, 160),
      lockedAfter: last.locked,
      visibleAfter: last.visible,
    });
    if (!last.locked) break;
  }
  return { status: last.locked ? 'still-locked' : 'unlocked', attempts, first, last };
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

/**
 * 判定 pubspec 是否为 Flutter **module**（`flutter create --template=module`）。
 *
 * 只看 `flutter:` 区块下的顶层 `module:` 键，不把依赖里任意 `module` 字样当命中。
 * 为什么单独抽出来：module 的 OHOS 平台目录固定是 `.ohos/`，与普通 app 的 `ohos/`
 * 不同；任何"平台目录在哪"的判断都必须先过这一关（P-242）。
 */
export async function detectFlutterModule(projectDir) {
  const text = await readText(path.join(projectDir, 'pubspec.yaml')).catch(() => null);
  if (text == null) return false;
  let inFlutter = false;
  for (const raw of String(text).split(/\r?\n/)) {
    if (/^\S/.test(raw)) {
      inFlutter = /^flutter:\s*(#.*)?$/.test(raw);
      continue;
    }
    if (inFlutter && /^\s+module:\s*(#.*)?$/.test(raw)) return true;
  }
  return false;
}

/**
 * 解析工程的 OHOS 平台目录（P-242）。
 *
 * 顺序即优先级：
 *   1. Flutter module → `.ohos/`（官方布局；即使残留 `ohos/` 也不采用，
 *      否则流水线会对着历史误生成的空壳目录构建）
 *   2. 普通工程且存在 `ohos/` → `ohos/`
 *   3. 普通工程只有 `.ohos/` → `.ohos/`
 *   4. 都不存在 → module 给 `.ohos`，其余给 `ohos`（供 scaffold 决定落点）
 *
 * 返回 `exists` 表示目录当前是否存在；调用方据此区分"已就位"与"待生成"。
 */
export async function resolveOhosPlatformDir(projectDir) {
  const isModule = await detectFlutterModule(projectDir);
  const ohos = path.join(projectDir, 'ohos');
  const dotOhos = path.join(projectDir, '.ohos');
  if (isModule) {
    return { dir: dotOhos, rel: '.ohos', kind: 'dot-ohos', isModule, exists: await isDir(dotOhos) };
  }
  if (await isDir(ohos)) return { dir: ohos, rel: 'ohos', kind: 'ohos', isModule, exists: true };
  if (await isDir(dotOhos)) return { dir: dotOhos, rel: '.ohos', kind: 'dot-ohos', isModule, exists: true };
  return { dir: ohos, rel: 'ohos', kind: 'ohos', isModule, exists: false };
}

/**
 * 解析 `.dart_tool/package_config.json` 为 Map<包名, 绝对目录>。
 *
 * 为什么需要：归档的 project-graph.json 会对 `<home>`/`<repo>` 做脱敏，
 * 于是 graph 里的 srcDir **不可能**再被下游脚本用来读写（gen_bridge 曾在
 * 归档结果上直接报"找不到源码目录（<home>/.pub-cache/...）"）。真正权威的
 * 是工程自己的 .dart_tool/package_config.json —— 它随 pub get 生成，路径真实。
 *
 * rootUri 两种形态都要吃：
 *   · file:///abs/path（pub 对 workspace 外包的写法）
 *   · 相对路径（pub 对同 workspace 内包的写法，相对 package_config 所在目录）
 * 纯函数，便于负向单测。
 */
export function parsePackageConfigMap(cfgRaw, cfgDir) {
  const out = new Map();
  let cfg;
  try { cfg = JSON.parse(String(cfgRaw ?? '')); } catch { return out; }
  const fileUriToPath = (uri) => {
    const parsed = new URL(uri);
    // 单元测试与归档结果里可能出现 POSIX 形态的 file URI；在 Windows 上
    // fileURLToPath('file:///home/...') 会抛错，于是保留 POSIX 路径本身。
    if (process.platform === 'win32' && !parsed.hostname && parsed.pathname.startsWith('/')
      && !/^\/[A-Za-z]:[\\/]/.test(parsed.pathname)) {
      return decodeURIComponent(parsed.pathname);
    }
    return fileURLToPath(parsed);
  };
  for (const pkg of cfg.packages ?? []) {
    if (!pkg?.name || !pkg?.rootUri) continue;
    const uri = String(pkg.rootUri);
    let abs;
    if (uri.startsWith('file:')) {
      try { abs = fileUriToPath(uri); } catch { continue; }
    } else {
      try { abs = path.resolve(cfgDir, decodeURIComponent(uri)); } catch { continue; }
    }
    out.set(pkg.name, abs);
  }
  return out;
}
/**
 * 在 pub cache 里按「名字-版本」找包目录，多镜像依次尝试。
 * 版本必须是 pub 解析后的**具体版本**（不能是 ^1.2.3 约束），否则目录名永远对不上。
 * 找不到精确版本时按名字前缀兜底（取版本号最高者），并回报 by: 'by-name'。
 */
export async function findPubCachePackageDir(name, version, {
  pubCache = process.env.PUB_CACHE || path.join(os.homedir(), '.pub-cache'),
} = {}) {
  const hosts = ['pub.dev', 'pub.flutter-io.cn', 'pub.dartlang.org'];
  if (version && !/^[\^~<>=]/.test(String(version))) {
    for (const host of hosts) {
      const cand = path.join(pubCache, 'hosted', host, `${name}-${version}`);
      if (await isDir(cand)) return { dir: cand, by: `pub-cache:${host}` };
    }
  }
  for (const host of hosts) {
    const hostDir = path.join(pubCache, 'hosted', host);
    if (!(await isDir(hostDir))) continue;
    let entries = [];
    try {
      entries = (await readdir(hostDir, { withFileTypes: true }))
        .filter((d) => d.isDirectory() && d.name.startsWith(`${name}-`))
        .map((d) => d.name);
    } catch { /* 无权限 */ }
    if (!entries.length) continue;
    entries.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    return { dir: path.join(hostDir, entries[0]), by: `pub-cache:${host}(by-name)` };
  }
  return { dir: null, by: null };
}

/**
 * 权威解析一个包的源码目录：package_config 优先，pub cache 兜底。
 * 返回 { dir, by }；dir 为 null 表示确实找不到（调用方必须如实报错，不得猜）。
 */
export async function resolvePackageSourceDir(projectDir, name, version, opts = {}) {
  if (projectDir) {
    const cfgPath = path.join(projectDir, '.dart_tool', 'package_config.json');
    const cfgRaw = await readText(cfgPath);
    if (cfgRaw) {
      const map = parsePackageConfigMap(cfgRaw, path.dirname(cfgPath));
      const cand = map.get(name);
      if (cand && await isDir(cand)) return { dir: cand, by: 'package-config' };
    }
  }
  return findPubCachePackageDir(name, version, opts);
}

/**
 * 解析包的**上游**源码目录，排除工程自己的 fork。
 *
 * 为什么需要：一旦 pubspec_overrides.yaml 指向 .flutter-ohos/forks/<pkg>，
 * 下一次 `pub get` 后 package_config.json 也会指向 fork。若再按 package_config
 * 重新 fork，就会"从 fork 复制到 fork"——先删目标再读源，直接把 fork 弄丢。
 * 所以：package_config 命中 forks 目录时，回退到 pub cache 的上游副本。
 */
export async function resolveUpstreamPackageSourceDir(projectDir, name, version, opts = {}) {
  const found = await resolvePackageSourceDir(projectDir, name, version, opts);
  const forksRoot = projectDir ? path.join(projectDir, '.flutter-ohos', 'forks') + path.sep : null;
  const inForks = Boolean(found.dir && forksRoot && (found.dir + path.sep).startsWith(forksRoot));
  if (found.dir && !inForks) return { ...found, isFork: false };
  const cache = await findPubCachePackageDir(name, version, opts);
  if (cache.dir) return { ...cache, by: `upstream:${cache.by}`, isFork: false };
  return { ...found, isFork: inForks };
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
export const HAP_WALK_SKIP = new Set(['node_modules', '.git', 'oh_modules', '.dart_tool', '.hvigor', '.idea']);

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

/**
 * 从 Dart 源码里提取 `part 'x.dart';` 指令（**不**匹配 `part of`、也不匹配注释行）。
 *
 * 为什么要单独抽出来：`part` 指向的文件是 codegen（build_runner）产物，
 * 干净 clone 里不存在；而 `flutter pub get` 不会生成它们，构建会直接报
 * "Can't use 'x.g.dart' as a part, because it has no 'part of' declaration"。
 * 这就是「需要先跑 codegen」的确定性信号。
 */
export function extractPartDirectives(src) {
  if (typeof src !== 'string') return [];
  const out = [];
  const re = /^\s*part\s+(['"])([^'"]+)\1\s*;/gm;
  let m;
  while ((m = re.exec(src)) !== null) out.push(m[2]);
  return out;
}

/**
 * 扫描工程 `lib/` 下 `part` 指向但磁盘上不存在的文件（只读，不写）。
 *
 * 返回 `{ scanned, parts, missing:[{owner,part}], evidence }`；
 * `missing` 非空 = 该工程必须先跑 build_runner 才能编译。
 */
export async function findMissingGeneratedParts(projectDir) {
  const lib = path.join(projectDir, 'lib');
  if (!(await isDir(lib))) return { scanned: 0, parts: 0, missing: [], evidence: '没有 lib/ 目录' };
  const files = await walk(lib, { filter: (f) => f.endsWith('.dart') });
  // smooth_app 实测有 `part 'package:smooth_app/...'` 写法：包内 URI 要映射到 lib/，
  // 否则会被误判成"缺失的生成文件"（把一个正常的 part 判成需要 codegen）。
  let selfName = null;
  try {
    const pub = await readText(path.join(projectDir, 'pubspec.yaml'));
    selfName = /^name:\s*([A-Za-z0-9_]+)/m.exec(pub)?.[1] ?? null;
  } catch { /* 没有 pubspec 就不解析 package: URI */ }
  const missing = [];
  let parts = 0;
  for (const f of files) {
    let src = '';
    try { src = await readText(f); } catch { continue; }
    for (const rel of extractPartDirectives(src)) {
      parts += 1;
      let target;
      if (rel.startsWith('package:')) {
        const rest = rel.slice('package:'.length);
        const slash = rest.indexOf('/');
        const pkg = slash > 0 ? rest.slice(0, slash) : rest;
        const sub = slash > 0 ? rest.slice(slash + 1) : '';
        // 外部包的 part 不归本工程生成；包内自引用映射到 lib/
        if (!selfName || pkg !== selfName || !sub) continue;
        target = path.join(lib, sub);
      } else {
        target = path.resolve(path.dirname(f), rel);
      }
      if (!(await isFile(target))) {
        const part = path.relative(projectDir, target);
        if (!missing.some((x) => x.part === part)) {
          missing.push({ owner: path.relative(projectDir, f), part });
        }
      }
    }
  }
  missing.sort((a, b) => (a.part < b.part ? -1 : a.part > b.part ? 1 : 0));
  return {
    scanned: files.length,
    parts,
    missing,
    evidence: `扫描 ${files.length} 个 lib/**/*.dart，part 指令 ${parts} 条，缺失 ${missing.length} 个`,
  };
}

/**
 * 纯判定：缺 part 文件时该不该跑 build_runner。
 *
 * action：
 *   skip —— 没有缺失，什么都不用做（幂等，重跑不会反复跑 codegen）
 *   run  —— 缺 part 且有 build_runner，可以自动补
 *   fail —— 缺 part 但没有 build_runner，工具链无法自动修，必须显式失败
 */
export function decideCodegen({ hasBuildRunner, missing }) {
  const n = Array.isArray(missing) ? missing.length : 0;
  if (n === 0) return { action: 'skip', detail: '所有 part 文件已就位，无需 codegen' };
  if (!hasBuildRunner) {
    return {
      action: 'fail',
      detail: `缺 ${n} 个 part 文件，但工程没有 build_runner 依赖 —— 无法自动生成`,
    };
  }
  return { action: 'run', detail: `缺 ${n} 个 part 文件，运行 build_runner 生成` };
}

export async function ensureDir(p) {
  await mkdir(p, { recursive: true });
  return p;
}

export async function writeJson(p, value, opts = {}) {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (opts && opts.root) return safeWriteFile(p, text, { root: opts.root });
  await ensureDir(path.dirname(p));
  await writeFile(p, text, 'utf8');
  return p;
}

/**
 * 记录"哪些文件是脚本自己写的"。
 *
 * ★ 为什么必须有：eval_report 的「人工修复数」要区分
 *   "agent 生成的改动" 和 "人手改的改动"，判据是 .flutter-ohos/provenance.json。
 *   但这个文件此前**全项目无人写入**，于是那个指标永远是"无法计算"，
 *   Gate 5 也就永远过不了 —— 指标变成了摆设。
 *   这里补上：每次脚本落盘后调用一次，按 phase 归组，路径统一相对工程根。
 *
 * 只追加不覆盖，且同 (phase, path) 去重，重复跑不会把文件撑大。
 */
export async function recordProvenance(outDir, phase, files) {
  // 过滤掉 `pubspec.yaml(unchanged)` 这类**状态标注**而不是真实路径的条目。
  // 它们混进 provenance 会被当成"agent 写过这个文件"，
  // 而那个路径根本不存在，git 对比时永远匹配不上，纯噪音。
  const list = (Array.isArray(files) ? files : [files])
    .filter((f) => typeof f === 'string' && f && !/\((unchanged|skipped|dry-run)\)$/.test(f));
  if (!list.length) return null;
  const p = path.join(outDir, 'provenance.json');
  const existing = (await readJson(p))?.value ?? { written: [] };
  const written = Array.isArray(existing.written) ? existing.written : [];
  const seen = new Set(written.map((w) => `${w.phase}::${w.path}`));
  const now = new Date().toISOString();
  for (const f of list) {
    // provenance 是跨平台审计证据：统一用 `/`，避免 Windows 反斜杠让
    // 下游的 falls/forks 前缀匹配以及归档 diff 在不同宿主机上失效。
    const rel = String(f).replace(/\\/g, '/');
    const key = `${phase}::${rel}`;
    if (seen.has(key)) {
      // 已记录过就只刷新时间，不重复堆积
      const hit = written.find((w) => `${w.phase}::${w.path}` === key);
      if (hit) hit.lastSeenAt = now;
      continue;
    }
    seen.add(key);
    written.push({ phase, path: rel, firstSeenAt: now, lastSeenAt: now });
  }
  await writeJson(p, {
    schema: 'flutter-ohos-expert/provenance@1',
    updatedAt: now,
    written,
  });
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

  // ★ 顺序是有讲究的，踩过一次：时间戳必须**先于** `:\d+:\d+` 规则处理。
  //   否则 "2026-01-02T03:04:05" 会被行号规则先啃掉中间，变成 "2026-01-02T03:<line>:<col>.678Z"，
  //   时间戳规则再也匹配不上 —— 同一错误换次构建就是"新指纹"，指纹库永远不命中。
  //   表现极其隐蔽：库在长，命中率始终 0，没有任何报错。
  s = s.replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, '<ts>');

  // 绝对路径 → <path>（先后处理 cwd 与常见根，避免被通用规则吃掉）
  s = s.replace(/(?:[A-Za-z]:[\\/]|\/)(?:[^\r\n():]*[\\/])[^\r\n():]*?\.(?:ets|ts|dart|json5?|yaml|har)(?=:\d+:\d+)/gu, '<path>');
  if (cwd) s = s.split(cwd).join('<cwd>');
  s = s.replace(/(?:[A-Za-z]:\\|\/)(?:[\w.@-]+[\\/]){2,}[\w.@-]+/g, '<path>');
  s = s.replace(/\b[0-9a-f]{8,}\b/gi, '<hex>');            // 随机 hash / build id
  s = s.replace(/:\d+:\d+/g, ':<line>:<col>');             // file:line:col
  s = s.replace(/\bline \d+\b/gi, 'line <n>');
  s = s.replace(/\b\d+(?:\.\d+)?\s?ms\b/g, '<n>ms');      // 耗时：12ms / 12.5 ms
  s = s.replace(/\b\d+(?:\.\d+)?\s?s\b(?!\w)/g, '<n>s');  // 秒：12s / 12.5 s（"12s" 也是每次不同）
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
/**
 * 当前模块是否作为 CLI 入口执行。
 *
 * ★ 不能用 `path.resolve(argv[1]) === path.resolve(new URL(import.meta.url).pathname)`：
 *   path.resolve 不解析符号链接。macOS 的 /tmp → /private/tmp、以及把 Skill 目录
 *   符号链接安装到宿主 skills/ 时，argv[1] 保留链接路径而 import.meta.url 是 Node
 *   已解析的真实路径，两边字符串不等 → 入口判为 false → 脚本静默不执行却 exit=0。
 *   两边都取 realpath，才让「符号链接安装」与「用户传绝对路径」都成立。
 */
export function isCliEntry(moduleUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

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
      // 等价替代声明：本项通过即认为 substitutes 里列出的项已被覆盖（见 summary()）
      substitutes: check.substitutes ?? [],
      // ★ 缺环境时的人工指引（见 env-matrix §9）。这里是**字段白名单** ——
      //   新增字段必须显式转发，否则 guarded() 里返回了也会被静默吃掉。
      nextActions: check.nextActions ?? [],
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
        substitutes: r.substitutes ?? opts.substitutes ?? [],
        detail: r.detail ?? '',
        evidence: r.evidence ?? '',
        autofix: r.autofix ?? null,
        nextActions: r.nextActions ?? [],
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
        nextActions: [],
        durationMs: Date.now() - started,
      });
    }
  }

  summary() {
    const by = (s) => this.checks.filter((c) => c.status === s).length;
    const failedCritical = this.checks.filter((c) => c.status === 'fail' && c.critical);
    // ★ critical 项 skip 也必须卡闸门。
    //   这是"skip 不等于 pass"在闸门层面的落地：一个关键检查没做，
    //   和它失败了，对"能不能进下一阶段"是同一个答案 —— 不知道就是不能过。
    //   第一版只卡 fail，于是 V2（签名 SPKI，无 p12 密码时必然 skip）
    //   会让闸门在"签名完全没验"的情况下显示 open=true。
    //
    // ★ 但"没验"有两种：一种是真没手段验，另一种是**有等价手段已经验过了**。
    //   前者必须卡，后者卡住就是误判。所以引入 substitutes 声明：
    //   声明 `substitutes: ['V2']` 的检查一旦 pass，就认为 V2 已被等价覆盖。
    //   例：V2 比对 p12 与证书的 SPKI，需口令，无口令必然 skip；
    //   V2b 用 hap-sign-tool verify-app 验签名产物 + 比 profile 的 bundle-name，
    //   不需要口令，且验的是**最终产物**而不是中间材料，证据其实更强。
    const passedIds = new Set(this.checks.filter((c) => c.status === 'pass').map((c) => c.id));
    const substitutedBy = new Map(); // 被替代项 id → 提供替代且已通过的 id
    for (const c of this.checks) {
      if (c.status !== 'pass') continue;
      for (const target of c.substitutes ?? []) substitutedBy.set(target, c.id);
    }
    const skippedCritical = this.checks.filter(
      (c) => c.status === 'skip' && c.critical && !substitutedBy.has(c.id),
    );
    // 被替代掉的 skip 项要**显式列出**，不能静默吞掉 —— 否则报告读者会以为它真跑过了
    const substitutedSkips = this.checks
      .filter((c) => c.status === 'skip' && c.critical && substitutedBy.has(c.id))
      .map((c) => `${c.id}←${substitutedBy.get(c.id)}`);
    return {
      total: this.checks.length,
      pass: by('pass'),
      warn: by('warn'),
      fail: by('fail'),
      skip: by('skip'),
      criticalFailed: failedCritical.map((c) => c.id),
      criticalSkipped: skippedCritical.map((c) => c.id),
      // 被等价替代掉的 skip：不阻断闸门，但必须出现在报告里（透明化）
      substitutedSkips,
      // 阶段闸门：任一 critical 项 fail 或"未被替代的" skip 即不允许进入下一阶段
      gateOpen: failedCritical.length === 0 && skippedCritical.length === 0,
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
/**
 * 平台常见的 SDK 安装位置 —— 显式配置（flutter config / OHOS_HOME / PATH）全部缺失时的兜底。
 *
 * 实测各平台 SDK 常常不在任何 env 变量里：
 *   macOS:
 *     - `~/Library/OpenHarmony/Sdk/{20,26}`（IDE SDK Manager 下载的用户目录，多版本并存）
 *     - `/Applications/DevEco-Studio.app/Contents/sdk/default`（IDE 内嵌）
 *   Linux（WSL2 x64 实测）:
 *     - `~/command-line-tools/sdk/default`（DevEco Command Line Tools 解压后的布局）
 *     - `~/deveco-studio/sdk`（本仓库 resolveTool 的默认 DevEco 根）
 *     - `/opt/command-line-tools/sdk`、`/usr/local/command-line-tools/sdk`
 *   Windows:
 *     - `%LOCALAPPDATA%/OpenHarmony/Sdk`
 *     - `C:\\Program Files\\Huawei\\DevEco Studio\\sdk`
 * 另有 `~/.ark-cli/runtime/sdk`（ark-cli 运行时）。
 * 只靠 env 探测会在装了 SDK 的机器上返回 null。
 *
 * `platform` 参数是为了让断言能用合成 home 在任意宿主上验证三平台分支，
 * 不依赖当前测试机恰好是哪个 OS。
 *
 * @param {{home?:string, platform?:string}} [opts]
 * @returns {string[]} 按优先级排列的候选 SDK 根目录（已去重）
 */
export function defaultSdkCandidates({ home = HOME, platform = process.platform } = {}) {
  const list = platform === 'darwin'
    ? [
        path.join(home, 'Library', 'OpenHarmony', 'Sdk'),
        path.join(home, 'Library', 'Huawei', 'Sdk'),
        '/Applications/DevEco-Studio.app/Contents/sdk',
        path.join(home, '.ark-cli', 'runtime', 'sdk'),
      ]
    : platform === 'win32'
      ? [
          path.join(home, 'AppData', 'Local', 'OpenHarmony', 'Sdk'),
          'C:\\Program Files\\Huawei\\DevEco Studio\\sdk',
          path.join(home, '.ark-cli', 'runtime', 'sdk'),
        ]
      : [
          // ★ Linux 分支不能沿用 macOS 的 ~/Library 候选：那会让 Linux 上的
          //   「默认兜底」实际只探测两条 Mac 路径，装了 SDK 也返回 null。
          path.join(home, 'command-line-tools', 'sdk'),
          path.join(home, 'deveco-studio', 'sdk'),
          '/usr/local/command-line-tools/sdk',
          '/opt/command-line-tools/sdk',
          path.join(home, '.ark-cli', 'runtime', 'sdk'),
        ];
  return [...new Set(list)];
}

/**
 * 判断一个 SDK 根目录是否真含可用版本分量。
 * 反例：`~/Library/Huawei/Sdk` 只有 `system-image/` 与 `licenses/`，目录存在但无法用于编译，
 * 必须跳过继续找下一个候选，而不是命中即返回。
 */
export async function sdkRootHasContent(dir) {
  if (await isFile(path.join(dir, 'sdk-pkg.json'))) return true;
  if (await isFile(path.join(dir, 'default', 'sdk-pkg.json'))) return true;
  let entries = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    const sub = path.join(dir, e.name);
    if (await isDir(path.join(sub, 'openharmony')) || await isDir(path.join(sub, 'ets'))) return true;
  }
  return false;
}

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
  const skippedWsl = [];
  const toolProbeNames = process.platform === 'win32' ? ['hvigorw.bat', 'hvigorw.cmd'] : ['hvigorw'];
  for (const name of toolProbeNames) {
    const r = await run(process.platform === 'win32' ? 'where' : 'which', [name], { timeoutMs: 8_000 });
    if (r.ok && r.stdout.trim()) {
      const lines = r.stdout.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
      for (const hit of lines) {
        // ★ WSL 的 PATH 里可能只有 Windows 侧 DevEco 的 hvigorw
        //   （/mnt/d/.../tools/hvigor/bin/hvigorw）。上溯会得到 Windows SDK
        //   /mnt/d/.../sdk，其 hdc 是 PE 文件，Linux 侧无法执行。
        //   跳过它，让 Linux 默认候选（~/command-line-tools/sdk）接管。
        if (isWslWindowsPath(hit)) { skippedWsl.push(hit); continue; }
        // <TOOL_HOME>/sdk/default/openharmony/toolchains/hvigorw → 上溯到 <TOOL_HOME>
        let p = path.dirname(hit);
        for (let i = 0; i < 6; i += 1) {
          if (await exists(path.join(p, 'sdk'))) { fromPath = path.join(p, 'sdk'); break; }
          const parent = path.dirname(p);
          if (parent === p) break;
          p = parent;
        }
        if (fromPath) break;
      }
      if (fromPath) break;
    }
  }
  push('PATH 反推（hvigorw 上溯）', fromPath,
    skippedWsl.length ? `已跳过 WSL Windows 互操作路径：${skippedWsl.join(', ')}` : '');

  // 选取第一个真实存在的
  let hit = null;
  for (const l of layers) {
    const candidate = l.corrected || l.value;
    if (!candidate) continue;
    if (await isDir(candidate)) { hit = { ...l, resolved: candidate }; break; }
  }

  // 第 5 层：平台默认安装位置（仅当显式配置全未命中时启用）
  // 逐个核实"存在且含可用分量"，只有 system-image/licenses 的空壳要跳过。
  const candidateProbes = [];
  if (!hit) {
    for (const c of defaultSdkCandidates({ env })) {
      const existsDir = await isDir(c);
      const hasContent = existsDir && await sdkRootHasContent(c);
      candidateProbes.push({ path: c, exists: existsDir, hasContent });
      if (existsDir && hasContent) {
        hit = { layer: '默认候选路径（平台常见安装位置）', value: c, resolved: c, note: '' };
        break;
      }
    }
  }

  const overridden = layers
    .filter((l) => {
      const c = l.corrected || l.value;
      return c && hit && c !== hit.resolved;
    })
    .map((l) => ({ layer: l.layer, value: l.corrected || l.value }));

  const candidateEvidence = candidateProbes
    .map((c) => `候选 ${c.path} → ${!c.exists ? '不存在' : c.hasContent ? '可用' : '存在但无 SDK 分量（跳过）'}`)
    .join('\n');

  return {
    resolved: hit?.resolved ?? null,
    hitLayer: hit?.layer ?? null,
    layers,
    candidateProbes,
    overriddenByHigherPriority: overridden,
    // evidence 直接给出"哪层生效、哪些被覆盖、每个候选的核实结果"，这是判据可复核的关键
    evidence: layers
      .map((l) => `${l.layer}=${l.corrected ?? l.value ?? '(not set)'}${l.corrected ? ' [已纠正]' : ''}${l.note ? ` (${l.note})` : ''}`)
      .join('\n') + (candidateEvidence ? `\n${candidateEvidence}` : ''),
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
/**
 * 把 (platformVersion, apiVersion) 合成 hvigor 能接受的 `compatibleSdkVersion` 字面量。
 *
 * ════════════════════════════════════════════════════════════
 * 为什么这里必须分档，不能"统一加括号"
 * ════════════════════════════════════════════════════════════
 * 第一版无条件拼 `${platformVersion}(${apiVersion})`，并注释"hvigor 两者都接受"。
 * 这句是**错的**，代价是一次完整构建失败：
 *
 *   hvigor ERROR: api version parameter is illegal!
 *   Expected format: <major>[.<minor>][.<patch>], e.g., "17", "17.2", "17.2.3"
 *
 * 依据 hvigor 源码（hvigor-ohos-plugin/src/common/version-regex.js）：
 *   newDotSeparatedVersion = /^([2-9][0-9])\.[1-9]?[0-9]\.[1-9]?[0-9]$/   ← API≥26 走这条
 *   oldVersionReg          = /\s*([1-9].[0-9].[0-9])\s*\(\s*(\d+)\s*\)\s*$/ ← API<26 走这条
 *
 * 也就是说：
 *   · API < 26 → `5.0.5(17)`  括号形态（major 必须是 1 位数 1–9）
 *   · API ≥ 26 → `26.0.0`     纯点分形态。写成 `26.0.0(26)` 会先落到 oldVersionReg，
 *                而它要求 major 只有一位，于是从 "26.0.0(26)" 的第 2 个字符开始匹配，
 *                得到 api="6.0.0"、fullVersion="26" —— 版本号被无声截断，
 *                随后 `new ApiVersion("26.0.0(26)")` 直接抛非法版本异常。
 *
 * 与 DevEco 自己的实现一致：version-const.js 的 getHosCompileVersion() 就是
 *   major >= API_VERSION_26 ? `${platformVersion}` : `${platformVersion}(${api})`
 */
export function formatSdkVersion(platformVersion, apiVersion) {
  if (!platformVersion) return null;
  const platform = String(platformVersion);
  const api = apiVersion == null ? null : String(apiVersion).trim();
  // apiVersion 缺失时无法判断档位；退化为纯点分（API≥26 形态），
  // 因为新 SDK 一定走这条路，旧的缺失场景本来也写不出正确括号。
  if (!api) return platform;
  const major = Number.parseInt(api, 10);
  if (!Number.isFinite(major)) return platform;
  return major >= 26 ? platform : `${platform}(${api})`;
}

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

  // 每个版本目录的候选元数据文件：
  //   - sdk-pkg.json：新结构（default/ 或多版本目录，字段嵌在 data 下）
  //   - ets/oh-uni-package.json：旧版多分量结构（API 20 实测，无 sdk-pkg.json，
  //     版本信息在各分量目录的 oh-uni-package.json，以 ets 分量为权威）
  const candidates = [];
  for (const vDir of versionDirs) {
    const base = path.join(sdkRoot, vDir);
    candidates.push({ apiDir: vDir, base, file: path.join(base, 'sdk-pkg.json'), kind: 'sdk-pkg' });
    // 旧布局：<sdk>/<api>/<module>/sdk-pkg.json
    try {
      const subs = (await readdir(base, { withFileTypes: true }))
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
      for (const s of subs) {
        candidates.push({ apiDir: vDir, base, file: path.join(base, s, 'sdk-pkg.json'), kind: 'sdk-pkg' });
      }
    } catch { /* 无权限或已删除，跳过 */ }
    // 旧版多分量结构兜底
    candidates.push({ apiDir: vDir, base, file: path.join(base, 'ets', 'oh-uni-package.json'), kind: 'oh-uni' });
  }

  const seen = new Set();
  const seenApiDir = new Set();
  for (const { apiDir, base, file, kind } of candidates) {
    if (seen.has(file)) continue;
    seen.add(file);
    const { value, error } = await readJson(file);
    if (!value || error) continue;

    let displayName;
    let platformVersion;
    let buildVersion;
    let apiVersion;

    if (kind === 'oh-uni') {
      // 旧结构：顶层即 {apiVersion, version:"6.0.0.47", displayName:"Ets", path:"ets"}
      // 同一版本目录只收一条（ets 分量权威；native/toolchains 未入候选，天然去重）
      if (seenApiDir.has(apiDir)) continue;
      apiVersion = value.apiVersion ?? value.api ?? null;
      buildVersion = value.version ?? value.sdkVersion ?? null;
      // 无 platformVersion 字段：从四段 version 取前三段（6.0.0.47 → 6.0.0）
      platformVersion = buildVersion
        ? String(buildVersion).split('.').slice(0, 3).join('.')
        : null;
      displayName = platformVersion ? `HarmonyOS ${platformVersion}` : null;
    } else {
      // 优先 data 层；无 data 时退回顶层（兼容其它 DevEco 版本）
      const d = value.data ?? value;
      apiVersion = d.apiVersion ?? d.api ?? null;
      // platformVersion 才是能进 compatibleSdkVersion 的形态；version 带构建号，不能直接用
      platformVersion = d.platformVersion ?? null;
      buildVersion = d.version ?? d.sdkVersion ?? null;
      displayName = d.displayName ?? null;
    }
    seenApiDir.add(apiDir);

    let compatible = null;
    if (apiVersion && platformVersion) compatible = formatSdkVersion(platformVersion, apiVersion);
    else if (apiVersion && buildVersion) {
      // 兜底：把四段版本砍成三段（26.0.0.105 → 26.0.0）
      const trimmed = String(buildVersion).split('.').slice(0, 3).join('.');
      compatible = formatSdkVersion(trimmed, apiVersion);
    }

    results.push({
      path: file,
      apiDir,
      kind,
      displayName,
      platformVersion,
      buildVersion,
      apiVersion,
      compatibleSdkVersion: compatible,
      // 该版本目录下是否真的是可用的 SDK（而非残留空壳）；统一按版本目录根判断，
      // 不按元数据文件所在目录（旧结构 file 在 ets/ 内，dirname 会指到 ets 自己）
      hasOpenHarmony: await isDir(path.join(base, 'openharmony'))
        || await isDir(path.join(base, 'ets'))
        || await isDir(path.join(base, 'js')),
    });
  }

  // 按 apiVersion 数值升序，便于"最低/最高"判断
  results.sort((a, b) => Number(a.apiVersion ?? 0) - Number(b.apiVersion ?? 0));

  const evidence = results.length
    ? results
      .map((r) => `${r.path}（来源 ${r.kind}）\n  apiVersion=${r.apiVersion} platformVersion=${r.platformVersion} buildVersion=${r.buildVersion}`
        + `\n  ⇒ compatibleSdkVersion="${r.compatibleSdkVersion}"${r.hasOpenHarmony ? '' : ' ⚠️ 该目录下无 openharmony/ets/js'}`
        + `${r.displayName ? `\n  displayName=${r.displayName}` : ''}`)
      .join('\n')
    : `在 ${sdkRoot} 下未找到任何可用 SDK 元数据（sdk-pkg.json / ets/oh-uni-package.json；已检查 ${versionDirs.length} 个版本目录：${versionDirs.join(', ') || '无'}）`;

  return {
    results,
    evidence,
    // 便利字段：最低 / 最高 API 版本，`compatibleSdkVersion` 应取最低可用版本
    lowest: results[0] ?? null,
    highest: results[results.length - 1] ?? null,
  };
}

/**
 * 跨全部候选根收集可用 SDK 版本（SDK 分散在多个安装位置时的统一入口）。
 *
 * 把"命中根 + defaultSdkCandidates()"去重后逐个读元数据，扁平化成
 * `{root, ...版本字段}` 列表并按 apiVersion 升序。
 * doctor 的版本覆盖度与 patch_ohos 的版本选择都基于它，避免两处各写一套聚合。
 *
 * @param {string|null} [preferredRoot] resolveSdkRoot 命中的根（可选）
 * @param {{defaultRoots?: string[]}} [opts] 默认候选根注入（测试用；生产不传即用平台默认）
 * @returns {Promise<{versions: object[], roots: string[], evidence: string,
 *          lowest: object|null, highest: object|null}>}
 */
export async function collectSdkAcrossRoots(preferredRoot = null, opts = {}) {
  // ★ 允许注入 defaultRoots：旧断言 U19 依赖「测试机默认候选中恰有 SDK」，
  //   在没装 SDK 的 Linux 上必红。注入合成夹具后，断言才测「无效首选根被跳过」
  //   这条逻辑本身，而不是测宿主机的安装状况。
  const { defaultRoots = defaultSdkCandidates() } = opts;
  const roots = [...new Set([preferredRoot, ...defaultRoots].filter(Boolean))];
  const versions = [];
  const probes = [];
  for (const root of roots) {
    if (!(await isDir(root))) { probes.push(`${root} → 不存在`); continue; }
    const r = await readSdkPkgVersions(root);
    const usable = r.results.filter((x) => x.compatibleSdkVersion);
    probes.push(`${root} → ${usable.length ? `API ${usable.map((x) => x.apiVersion).join(', ')}` : '无可用版本'}`);
    for (const v of usable) versions.push({ root, ...v });
  }
  versions.sort((a, b) => Number(a.apiVersion ?? 0) - Number(b.apiVersion ?? 0));
  return {
    versions,
    roots,
    lowest: versions[0] ?? null,
    highest: versions[versions.length - 1] ?? null,
    evidence: probes.join('\n'),
  };
}

// ─────────────────────────────────────────────────────────────
// 工具定位（PATH 之外的自愈：DevEco 内置工具 / fvm 安装的 Flutter）
// ─────────────────────────────────────────────────────────────

/** 从 `where` 的多行命中里选真正可启动的 Windows wrapper，纯函数便于回归。 */
export function choosePathHit(hits, platform = process.platform) {
  const list = (Array.isArray(hits) ? hits : []).map((x) => String(x).trim()).filter(Boolean);
  if (!list.length) return null;
  if (platform !== 'win32') return list[0];
  return list.find((x) => /\.exe$/i.test(x))
    ?? list.find((x) => /\.cmd$/i.test(x))
    ?? list.find((x) => /\.bat$/i.test(x))
    ?? list[0];
}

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
/**
 * Linux/WSL 下识别「Windows 互操作路径」：`/mnt/c/...`、`/mnt/d/...`。
 *
 * 为什么必须单独识别：WSL 的 PATH 里会混入 Windows 侧 DevEco 的
 * `<drive>:/Program Files/Huawei/DevEco Studio/tools/ohpm/bin/ohpm`。
 * 它是给 Windows 用的脚本/wrapper，Linux 侧直接执行会卡住或行为异常；
 * 而 `which` 往往只返回它，掩盖了同一台机器上原生 command-line-tools 的存在。
 */
export function isWslWindowsPath(p, { platform = process.platform } = {}) {
  if (platform !== 'linux') return false;
  return /^\/mnt\/[a-zA-Z]\//.test(String(p ?? ''));
}

/** 把 PATH 命中拆成「原生」与「WSL Windows 互操作」两组，原生优先。 */
export function partitionPathHits(hits, { platform = process.platform } = {}) {
  const native = [];
  const deferredWsl = [];
  for (const raw of Array.isArray(hits) ? hits : []) {
    const hit = String(raw).trim();
    if (!hit) continue;
    if (isWslWindowsPath(hit, { platform })) deferredWsl.push(hit);
    else native.push(hit);
  }
  return { native, deferredWsl };
}

/**
 * 生成工具的候选查找顺序（纯函数，便于负向单测）：
 *   PATH 原生命中 → SDK/DevEco/CLI 原生候选 → PATH 中的 WSL Windows 互操作路径。
 *
 * ★ 最后一项是「不得已的回退」，不是首选：WSL 下 Windows ohpm 常直接超时，
 *   若把它排在原生 command-line-tools 前面，doctor 会把「工具其实就在旁边」
 *   误报成「ohpm 不可用」。
 */
export function orderToolCandidates({ pathHits = [], nativeCandidates = [], platform = process.platform } = {}) {
  const { native, deferredWsl } = partitionPathHits(pathHits, { platform });
  // ★ Windows `where ohpm` 会同时列出无扩展名的 Unix 脚本与 ohpm.bat，
  //   第一条不可直接 spawn。先把 PATHEXT 可启动的那条提到首位，再拼候选；
  //   其余命中保留为回退。Linux/macOS 上 choosePathHit 原样返回首条。
  const preferred = choosePathHit(native, platform);
  const preferredNative = preferred
    ? [preferred, ...native.filter((p) => p !== preferred)]
    : native;
  const ordered = [
    ...preferredNative.map((p) => ({ path: p, source: 'PATH' })),
    ...nativeCandidates,
    ...deferredWsl.map((p) => ({ path: p, source: 'PATH-WSL' })),
  ];
  return { ordered, deferredWsl };
}

/**
 * 判定「PATH 首个命中」是否落在 WSL Windows 互操作路径上。
 *
 * ★ 为什么 resolveTool 已经延后 /mnt 路径，这里还要单独判一次：
 *   `flutter build hap` 不经过 resolveTool —— 它按 PATH 直接 spawn `hvigorw`。
 *   实测（WSL2 x64，2026-12-04）：PATH 首个 hvigorw 是
 *   `/mnt/d/Program Files/Huawei/DevEco Studio/tools/hvigor/bin/hvigorw`（6.26.8），
 *   构建报 hvigor `00303312 Cannot find the corresponding SDK version
 *   under the specified SDK path`；把 `~/command-line-tools/bin`（hvigorw 6.26.22）
 *   放到 PATH 首位后，同一工程同一命令构建通过。
 *   doctor 的三项工具探测全绿、构建却失败，正是这个错配造成的。
 *
 * @param {{platform?:string, which?:Record<string,string|string[]|null>}} [opts]
 * @returns {{ok:boolean, shadowed:{name:string,path:string}[]}}
 */
export function classifyPathShadow({ platform = process.platform, which = {} } = {}) {
  const shadowed = [];
  for (const [name, raw] of Object.entries(which ?? {})) {
    const list = Array.isArray(raw) ? raw : String(raw ?? '').split(/\r?\n/);
    const p = String(list.find((x) => String(x ?? '').trim()) ?? '').trim();
    if (p && isWslWindowsPath(p, { platform })) shadowed.push({ name, path: p });
  }
  return { ok: shadowed.length === 0, shadowed };
}

/** Linux 原生 DevEco Command Line Tools 的 bin 目录候选（含从 SDK 根同级反推）。 */
export function linuxCliBinCandidates({ sdkRoot = null, home = HOME } = {}) {
  const dirs = [];
  if (sdkRoot) {
    // Linux-only 路径候选必须用 POSIX 语义：Windows 宿主上 path.resolve('/opt/x') 会变成 D:\opt\x。
    const abs = path.posix.resolve(String(sdkRoot));
    dirs.push(path.posix.join(path.posix.basename(abs) === 'sdk' ? path.posix.dirname(abs) : abs, 'bin'));
  }
  dirs.push(
    path.posix.join(home, 'command-line-tools', 'bin'),
    '/usr/local/command-line-tools/bin',
    '/opt/command-line-tools/bin',
  );
  return [...new Set(dirs)];
}

/**
 * 为 flutter 子进程生成 PATH 补丁：Linux 上让原生 hvigorw 优先于 WSL Windows 版本。
 *
 * 只做一件事：把一个**确实含 hvigorw**的原生 bin 目录插到 PATH 最前。
 * 找不到就原样返回，不凭空造目录、不改非 Linux 宿主。
 *
 * @returns {Promise<{changed:boolean, dir:string|null, env:Record<string,string>, reason:string}>}
 */
export async function linuxCliPathEnv({
  platform = process.platform,
  sdkRoot = null,
  home = HOME,
  pathValue = process.env.PATH ?? '',
  fileCheck = isFile,
  delimiter = null,
} = {}) {
  if (platform !== 'linux') {
    return { changed: false, dir: null, env: {}, reason: `平台 ${platform} 不需要 PATH 修正` };
  }
  // Linux 的 PATH 分隔符固定是 ':'；Windows 宿主上跑测试时 path.delimiter 是 ';'，不能直接复用。
  const sep = delimiter ?? (platform === 'linux' ? ':' : path.delimiter);
  const parts = String(pathValue).split(sep).filter(Boolean);
  for (const dir of linuxCliBinCandidates({ sdkRoot, home })) {
    if (!dir || isWslWindowsPath(dir, { platform })) continue;
    if (!(await fileCheck(path.posix.join(dir, 'hvigorw')))) continue;
    if (parts[0] === dir) {
      return { changed: false, dir, env: {}, reason: 'PATH 已优先命中该目录' };
    }
    return { changed: true, dir, env: { PATH: [dir, ...parts].join(sep) }, reason: `PATH 前置 ${dir}` };
  }
  return { changed: false, dir: null, env: {}, reason: '未找到原生 command-line-tools/bin（含 hvigorw）' };
}

/**
 * 定位一个外部工具，按「PATH → SDK 同级 CLI → DevEco 内置工具目录」查找。
 *
 * **为什么必须有第二/三级**：DevEco Studio 的 `hdc` 装在
 * `<DEVECO>/sdk/default/openharmony/toolchains/hdc`，**不会**自动进 PATH。
 * Linux 的 DevEco Command Line Tools 则把 `ohpm` / `hvigorw` 放在
 * `<TOOL_HOME>/bin/`（SDK 根的同级目录），同样不会自动进 PATH。
 * 只查 PATH 会得到「设备探测不可用」的假警报，而实际工具就在机器上。
 *
 * ★ WSL 特例：PATH 里的 `/mnt/<drive>/...` 是 Windows 互操作路径，必须延后。
 *   实测 WSL2 上 `which ohpm` 只返回
 *   `/mnt/d/Program Files/Huawei/DevEco Studio/tools/ohpm/bin/ohpm`，
 *   直接执行会超时；而 `~/command-line-tools/bin/ohpm` 完全可用。
 *
 * @param {string} name 工具名（不带扩展名）
 * @param {object} [opts]
 * @param {string} [opts.devecoRoot] DevEco Studio 安装根，默认按平台猜
 * @param {string} [opts.sdkRoot] SDK 根（$TOOL_HOME/sdk），用于找 toolchains 与同级 CLI
 * @param {string} [opts.platform] 注入平台（测试用，默认 process.platform）
 * @returns {Promise<{path:string|null, source:string, tried:string[]}>}
 */
export async function resolveTool(name, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const tried = [];
  // Node 工具在 Windows 上常以 .cmd/.bat 分发（npm、ohpm、hvigorw 都是）。
  // 不能一律拼 .exe，否则工具明明存在却会被 doctor 判成缺失。
  const toolNames = platform === 'win32'
    ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`]
    : [name];

  // 第 1 级：PATH（但 WSL Windows 互操作路径延后）
  const where = await run(platform === 'win32' ? 'where' : 'which', [name], { timeoutMs: 6_000 });
  tried.push(`PATH (${platform === 'win32' ? 'where' : 'which'} ${name})`);
  const pathHits = where.ok && where.stdout.trim()
    ? where.stdout.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
    : [];

  // 第 2/3 级：SDK toolchains + Linux CLI 同级目录 + DevEco 内置目录
  const devecoRoot = opts.devecoRoot ?? (platform === 'darwin'
    ? '/Applications/DevEco-Studio.app/Contents'
    : platform === 'win32'
      ? 'C:\\Program Files\\Huawei\\DevEco Studio'
      : `${HOME}/deveco-studio`);

  // SDK 根可能有多个来源：显式透传 → DEVECO_SDK_HOME / OHOS_SDK_HOME / OHOS_HOME
  // → DevEco 默认目录。★ 不能只认 opts.sdkRoot：patch_ohos 等调用方只传 cwd，
  // Linux 上 hdc 在 ~/command-line-tools/sdk/...，不读环境变量就永远找不到。
  const sdkRoots = [];
  const addSdkRoot = (root) => {
    if (!root) return;
    let d = path.resolve(String(root));
    if (['default', 'openharmony', 'hms'].includes(path.basename(d))) d = path.dirname(d);
    if (!sdkRoots.includes(d)) sdkRoots.push(d);
  };
  addSdkRoot(opts.sdkRoot);
  for (const envName of ['DEVECO_SDK_HOME', 'OHOS_SDK_HOME', 'OHOS_HOME']) addSdkRoot(process.env[envName]);
  addSdkRoot(path.join(devecoRoot, 'sdk'));
  // ★ WSL 下 DEVECO_SDK_HOME 可能指向 /mnt/d/...（Windows SDK）。原生 Linux SDK 优先，
  //   Windows 路径只作为最后回退，避免把 PE 格式的 hdc 当成可用工具。
  const sdkRootsNative = sdkRoots.filter((r) => !isWslWindowsPath(r));
  const sdkRootsWsl = sdkRoots.filter((r) => isWslWindowsPath(r));
  const orderedSdkRoots = [...sdkRootsNative, ...sdkRootsWsl];

  const candidates = [];

  // ★ Linux DevEco Command Line Tools 布局：<TOOL_HOME>/bin/<tool> 与
  //   <TOOL_HOME>/<tool>/bin/<tool>。sdkRoot 通常是 <TOOL_HOME>/sdk，
  //   因此从 sdkRoot 的父目录即可反推；同时接受 DEVECO_SDK_HOME /
  //   OHOS_SDK_HOME / OHOS_HOME 及常见安装位置。
  // 该布局在 Windows 的 portable command-line-tools 上同样成立（bin/<tool>.bat），
  // 因此不做平台分支；不存在的路径只是多一次 isFile 检查。
  {
    const nativeHomes = [];
    const wslHomes = [];
    for (const root of orderedSdkRoots) {
      const home = path.basename(root) === 'sdk' ? path.dirname(root) : root;
      (isWslWindowsPath(home) ? wslHomes : nativeHomes).push(home);
    }
    nativeHomes.push(path.join(HOME, 'command-line-tools'), '/usr/local/command-line-tools', '/opt/command-line-tools');
    for (const home of [...new Set([...nativeHomes, ...wslHomes])]) {
      for (const toolName of toolNames) {
        candidates.push({ path: path.join(home, 'bin', toolName), source: 'cli-sibling' });
        candidates.push({ path: path.join(home, name, 'bin', toolName), source: 'cli-sibling' });
      }
    }
  }

  for (const sdkRoot of orderedSdkRoots) {
    for (const toolName of toolNames) {
      // SDK toolchains：hdc / restool / syscapcheck 等
      candidates.push(
        { path: path.join(sdkRoot, 'default', 'openharmony', 'toolchains', toolName), source: 'deveco-builtin' },
        { path: path.join(sdkRoot, 'default', 'hms', 'toolchains', toolName), source: 'deveco-builtin' },
      );
    }

    // ★ macOS 的 SDK Manager 把版本装在 `~/Library/OpenHarmony/Sdk/<api>/toolchains`，
    //   没有 `default/` 这一层；不同 API 还可能各自带 hdc。只查 `default/` 会在
    //   “DevEco 未装 / 只用 SDK Manager”的 macOS 机器上把 hdc 判成不存在。
    //   这里枚举 sdkRoot 下的版本目录，按版本号降序（新 SDK 优先），全部纳入候选。
    try {
      const entries = await readdir(sdkRoot, { withFileTypes: true });
      const dirs = entries
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => e.name)
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const d of dirs) {
        for (const toolName of toolNames) {
          candidates.push(
            { path: path.join(sdkRoot, d, 'openharmony', 'toolchains', toolName), source: 'deveco-builtin' },
            { path: path.join(sdkRoot, d, 'hms', 'toolchains', toolName), source: 'deveco-builtin' },
            { path: path.join(sdkRoot, d, 'toolchains', toolName), source: 'deveco-builtin' },
          );
        }
      }
    } catch { /* sdkRoot 不存在或不可读：继续走下一个候选 */ }
  }

  for (const toolName of toolNames) {
    candidates.push(
      // DevEco 自带工具：ohpm / hvigor / node
      { path: path.join(devecoRoot, 'tools', 'ohpm', 'bin', toolName), source: 'deveco-builtin' },
      { path: path.join(devecoRoot, 'tools', 'hvigor', 'bin', toolName), source: 'deveco-builtin' },
      { path: path.join(devecoRoot, 'tools', 'node', 'bin', toolName), source: 'deveco-builtin' },
      { path: path.join(devecoRoot, 'tools', 'hvigorw', toolName), source: 'deveco-builtin' },
    );
  }

  const { ordered } = orderToolCandidates({
    pathHits,
    nativeCandidates: candidates,
    platform,
  });

  for (const c of ordered) {
    tried.push(`${c.source}: ${c.path}`);
    if (await isFile(c.path)) {
      try { await access(c.path, FS.X_OK); } catch { /* 不具可执行位也返回，交由调用方判定 */ }
      // ★ 同时给 path 与 command 两个键，且值相同。
      //   这是被三次同类事故逼出来的兼容做法：调用方一会儿写 `.path`、一会儿写 `.command`，
      //   取错就是 null，而 null 的表现是"工具不存在"——会把人引向完全错误的方向
      //   （去查 PATH、去重装 DevEco，而工具其实就在那儿）。
      //   与其靠记忆记住哪个函数返回哪个键，不如让两个键都在。
      return { path: c.path, command: c.path, source: c.source, tried };
    }
  }
  return { path: null, command: null, source: 'not-found', tried };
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
 * **排序不能只按版本号字符串**，有四条优先级（本机实测踩到过）：
 *   1. 工程 `.fvmrc` 显式指定的版本最高，工程自己的 pin 不能被全局偏好覆盖。
 *   2. CPF-Flutter 来源优先于其它 fork —— 这是用户明确指定的默认来源；
 *      CPF 当前的预发布版也应优先于旧 fork 的正式版，但 evidence 必须保留 pre 标记。
 *   3. 正式发布版优先于 dev/preview/beta/pre —— `3.47.9-ohos-dev` 的版本号字符串
 *      比 `3.47.9-ohos-1.0.0` 大（"d" > "1"），纯字典序会错选 dev。
 *   4. `repositoryUrl` 是 HTTPS 的优先于 SSH —— SSH 会让 flutter_tools 依赖解析失败。
 *
 * @param {object} [opts]
 * @param {string} [opts.cwd] 用于读取工程级 `.fvmrc`
 * @returns {Promise<{path:string|null, sdkRoot:string|null, source:string, candidates:object[]}>}
 */

/**
 * 判断一个 Flutter 候选是否来自 CPF-Flutter 分叉。
 *
 * 不能只匹配版本号：同一个 tag 可能同时存在于多个 fork。FVM 的 `cpf/` 目录名
 * 在 SDK 首次初始化前也能稳定保留来源；初始化后 `repositoryUrl` 是第二处独立证据。
 */
export function isCpfFlutterSource(candidate = {}) {
  const source = String(candidate.source ?? '');
  const repositoryUrl = String(candidate.repositoryUrl ?? '');
  return /^fvm:cpf(?:\/|$)/i.test(source)
    || /(?:^|[/:])CPF-Flutter\/flutter_flutter(?:\.git)?(?:[/?#]|$)/i.test(repositoryUrl);
}

/** 判断候选 tag/source 是否带预发布标记；frameworkVersion 可能丢掉 tag 后缀。 */
function isPrereleaseFlutterCandidate(candidate = {}) {
  const identity = `${candidate.version ?? ''} ${candidate.source ?? ''}`;
  return /(?:^|[.+\-_])(?:dev|preview|beta|alpha|master|main|pre(?:release)?|rc\d*)(?:$|[.+\-_])/i.test(identity);
}

/**
 * Flutter 候选的确定性评分。导出为纯函数以便负向单测直接锁定优先级。
 *
 * 分值刻意分层：`.fvmrc` (1000) > CPF-Flutter (500) > 正式版 (100) >
 * HTTPS (30) > 已初始化 (50) > PATH (40)。因此 CPF pre 会压过旧 fork stable，
 * 但工程显式 pin 的旧 fork 仍会压过全局 CPF 偏好。
 */
export function flutterCandidateScore(candidate = {}, preferred = null) {
  let score = 0;
  if (preferred && (String(candidate.source ?? '').includes(preferred) || candidate.version === preferred)) score += 1000;
  if (isCpfFlutterSource(candidate)) score += 500;
  if (!isPrereleaseFlutterCandidate(candidate)) score += 100;
  if (candidate.repositoryUrl) {
    score += /^https:\/\//.test(candidate.repositoryUrl) ? 30 : /^git@|^ssh:/.test(candidate.repositoryUrl) ? 0 : 15;
  } else {
    score += 10;
  }
  if (candidate.setup) score += 50;
  if (candidate.source === 'PATH') score += 40;
  return score;
}

/** 机器可读的入选理由，doctor 直接把它写进 evidence。 */
function flutterPriorityReason(candidate = {}, preferred = null) {
  const reasons = [];
  if (preferred && (String(candidate.source ?? '').includes(preferred) || candidate.version === preferred)) reasons.push('fvmrc-pin');
  if (isCpfFlutterSource(candidate)) reasons.push('CPF-Flutter');
  reasons.push(isPrereleaseFlutterCandidate(candidate) ? 'prerelease' : 'stable');
  if (/^https:\/\//.test(candidate.repositoryUrl ?? '')) reasons.push('https');
  else if (/^git@|^ssh:/.test(candidate.repositoryUrl ?? '')) reasons.push('ssh');
  else reasons.push('repo-unknown');
  if (candidate.setup) reasons.push('setup');
  if (candidate.source === 'PATH') reasons.push('PATH');
  return reasons.join(' > ');
}

/**
 * 常见 Flutter clone 位置（纯函数，便于用合成 home 做平台无关断言）。
 *
 * Linux 上实测 SDK 常放在 `~/sdk/flutter-ohos`（DevEco/社区脚本的默认落点），
 * 既不在 PATH、也不在旧的 `/usr/local/flutter`、`~/flutter` 三个位置。
 * 只查旧三处会让 doctor 在「Flutter 明明装了」时判 `env.flutter.bin` 缺失。
 *
 * @param {{home?:string, platform?:string}} [opts]
 * @returns {string[]} 已去重的候选根
 */
export function commonFlutterRoots({ home = HOME, platform = process.platform } = {}) {
  const roots = platform === 'win32'
    ? ['C:\\flutter', path.join(home, 'flutter'), path.join(home, 'dev', 'flutter')]
    : ['/usr/local/flutter', path.join(home, 'flutter'), path.join(home, 'dev', 'flutter')];
  // ★ Linux 常见 SDK 布局；macOS/Windows 上同一路径不存在时只是多一次 isFile 检查。
  roots.push(path.join(home, 'sdk', 'flutter-ohos'), path.join(home, 'sdk', 'flutter'));
  return [...new Set(roots)];
}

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


  // 第 1 级：PATH
  const w = await run(process.platform === 'win32' ? 'where' : 'which', ['flutter'], { timeoutMs: 8_000 });
  if (w.ok && w.stdout.trim()) {
    const p = choosePathHit(w.stdout.split(/\r?\n/));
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

  // 第 3 级：常见 clone 位置（含 Linux 的 ~/sdk/flutter-ohos）
  for (const p of commonFlutterRoots()) {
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

  // 先给每个候选留下分数与理由，再排序；doctor 的 evidence 因此可复核“为什么选它”。
  const ranked = candidates.map((candidate) => ({
    ...candidate,
    sourcePriority: flutterCandidateScore(candidate, preferred),
    priorityReason: flutterPriorityReason(candidate, preferred),
  }));

  ranked.sort((a, b) => {
    const d = b.sourcePriority - a.sourcePriority;
    if (d !== 0) return d;
    return String(b.version ?? '').localeCompare(String(a.version ?? ''), undefined, { numeric: true });
  });

  const chosen = ranked[0] ?? null;

  return {
    path: chosen?.path ?? null,
    sdkRoot: chosen?.path ? path.dirname(path.dirname(chosen.path)) : null,
    source: chosen?.source ?? 'not-found',
    candidates: ranked,
    preferredFromFvmrc: preferred,
    preferredRepository: chosen && isCpfFlutterSource(chosen) ? 'cpf' : null,
    sourcePriority: chosen?.sourcePriority ?? null,
    priorityReason: chosen?.priorityReason ?? null,
    priorityPolicy: '.fvmrc-pin > CPF stable > CPF pre > other stable > other pre/HTTPS > SSH',
  };
}

/**
 * 检查 Flutter SDK 的 OHOS 引擎工件是否完整。
 *
 * ★ 为什么需要这条：`flutter test` / `flutter build hap` 会按需下载
 *   `ohos-arm64{,-profile,-release}` 三档工件；下载失败时 Flutter 往往只给
 *   “Failed to download ...” 或退出码 1，真正原因（URL 里的 `+` 被双重编码）
 *   被埋在 artifact updater 的告警里。macOS 上 3.50.0+ohos-1.0.0 实测即如此：
 *   `bin/internal/dart-sdk-url.ohos` 写的是 `%252B`，AtomGit 当前路由要 `%2B`，
 *   于是三档 har 全部缺失，`flutter test` 第一步就 404。
 *
 * 本函数只读，不修；doctor 用它把“缺什么、为什么、怎么修”变成可复核证据。
 *
 * @param {string|null} flutterSdkRoot Flutter SDK 根（含 bin/flutter）
 * @returns {Promise<{complete:boolean, criticalComplete:boolean, missing:object[],
 *                    missingCritical:object[], missingOptional:object[],
 *                    brokenUrls:object[], configPath:string, hasConfig:boolean,
 *                    version:string|null}>}
 */
/**
 * OHOS 引擎工件的用途分级。
 *
 * ★ 不是三档一律必需（本轮评审纠正）：
 *   - debug：`flutter test -d` 用；
 *   - release：`build hap` 默认模式用；
 *   - profile：本流水线从不产生 profile 包，缺了不该把 Gate 1 拦死。
 *   同时 HarmonyOS x64 PC 下载的是 `ohos-x64-*`，只查 arm64 会把"已经齐全"
 *   误判成缺失，所以每个用途给 arm64/x64 两个候选目录，任一有 har 即算存在。
 */
export const OHOS_ARTIFACT_TIERS = [
  { tier: 'debug', modes: ['ohos-arm64', 'ohos-x64'], critical: true },
  { tier: 'profile', modes: ['ohos-arm64-profile', 'ohos-x64-profile'], critical: false },
  { tier: 'release', modes: ['ohos-arm64-release', 'ohos-x64-release'], critical: true },
];

export async function ohosArtifactStatus(flutterSdkRoot) {
  const missing = [];
  const brokenUrls = [];
  if (!flutterSdkRoot) {
    const unknown = { tier: 'all', mode: 'all', modes: ['all'], path: '(未解析到 Flutter SDK 根)' };
    return {
      complete: false,
      criticalComplete: false,
      missing: [unknown],
      missingCritical: [unknown],
      missingOptional: [],
      brokenUrls,
      configPath: '(unknown)',
      hasConfig: false,
      version: null,
    };
  }

  const engine = path.join(flutterSdkRoot, 'bin', 'cache', 'artifacts', 'engine');
  for (const { tier, modes, critical } of OHOS_ARTIFACT_TIERS) {
    let present = false;
    for (const mode of modes) {
      if (await isFile(path.join(engine, mode, 'flutter.har'))) { present = true; break; }
    }
    if (!present) {
      // 主候选保留 arm64 名字（旧消费方按 mode 精确匹配），候选全量放 modes。
      missing.push({ tier, critical, mode: modes[0], modes, path: path.join(engine, modes[0], 'flutter.har') });
    }
  }
  const missingCritical = missing.filter((m) => m.critical);
  const missingOptional = missing.filter((m) => !m.critical);

  const versionJson = await readJson(path.join(flutterSdkRoot, 'bin', 'cache', 'flutter.version.json'));
  const version = versionJson.value?.frameworkVersion ?? null;
  const configPath = path.join(flutterSdkRoot, 'bin', 'internal', 'dart-sdk-url.ohos');
  const configText = await readText(configPath);
  if (configText != null && String(version ?? '').includes('+')) {
    for (const line of configText.split(/\r?\n/)) {
      const entry = line.trim();
      if (!entry || entry.startsWith('#')) continue;
      const i = entry.indexOf(':');
      if (i <= 0) continue;
      const key = entry.slice(0, i);
      const url = entry.slice(i + 1).trim();
      // AtomGit 对 `+` 的路径解码分两层：当前可用写法是单层 `%2B`；
      // `%252B` 会被 CDN 再解成 `%2B` 后当成普通字符，最终 404（实测 3.50.0）。
      if (/%252B/i.test(url)) brokenUrls.push({ key, url });
    }
  }

  return {
    complete: missing.length === 0,
    // 流水线真正需要的两档；profile 缺失只降级为可选告警。
    criticalComplete: missingCritical.length === 0,
    missing,
    missingCritical,
    missingOptional,
    brokenUrls,
    configPath,
    hasConfig: configText != null,
    version,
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

// ─────────────────────────────────────────────────────────────
// 自检
// ─────────────────────────────────────────────────────────────

/**
 * 公共底座的自检。用 `node scripts/shared/utils.mjs --self-test` 跑。
 *
 * ★ 为什么底座也要自检：
 *   底座出错的后果是**所有脚本一起错**，而且错的样子往往很隐蔽。
 *   U1 这条尤其重要 —— 它测的是"超时真的会返回吗"。
 *   在修复之前，run() 超时后会永久挂起（只杀了 flutter wrapper，
 *   它派生的 dart 进程变孤儿持着管道，close 事件永不触发）。
 *   这个 bug 的外在表现只是"脚本卡住"，没有任何报错，靠肉眼极难发现。
 */
export async function runUtilsSelfTest() {
  const cases = [];

  // U1 ★ 超时必须真的返回（回归测试：曾经永久挂起）
  // 用当前 node 自己造长任务，避免把自检绑死在 POSIX `sh` 上。
  {
    const t0 = Date.now();
    const r = await run(process.execPath, ['-e', 'console.log("START"); setTimeout(() => {}, 30000)'], { timeoutMs: 1500 });
    const dur = Date.now() - t0;
    cases.push({
      id: 'U1',
      name: 'run() 超时必须返回，且保留已收集的输出（防孤儿进程挂起）',
      pass: r.timedOut === true && dur < 10_000 && r.stdout.includes('START'),
      got: `timedOut=${r.timedOut} 耗时=${dur}ms stdout=${JSON.stringify(r.stdout.trim())}`,
    });
  }

  // U2 正常命令不受影响：detached 不能把正常路径搞坏
  {
    const r = await run(process.execPath, ['-e', 'console.log("hello")'], { timeoutMs: 10_000 });
    cases.push({
      id: 'U2',
      name: '正常命令仍能正确收集输出与退出码',
      pass: r.ok === true && r.code === 0 && r.stdout.trim() === 'hello' && r.timedOut === false,
      got: `ok=${r.ok} code=${r.code} out=${JSON.stringify(r.stdout.trim())}`,
    });
  }

  // U3 非零退出码必须如实报告（不能吞成 ok=true）
  {
    const r = await run(process.execPath, ['-e', 'console.error("bad"); process.exit(7)'], { timeoutMs: 10_000 });
    cases.push({
      id: 'U3',
      name: '非零退出码如实上报',
      pass: r.ok === false && r.code === 7 && r.stderr.includes('bad'),
      got: `ok=${r.ok} code=${r.code}`,
    });
  }

  // U4 命令不存在时不得抛出未捕获异常
  {
    const r = await run('this-command-does-not-exist-xyz', [], { timeoutMs: 5000 });
    cases.push({
      id: 'U4',
      name: '命令不存在时返回 spawnError 而不是抛异常',
      pass: r.ok === false && Boolean(r.spawnError),
      got: `ok=${r.ok} spawnError=${(r.spawnError ?? '').slice(0, 40)}`,
    });
  }

  // U4b ★ PATH 末尾是普通文件时，spawn 会在调用栈内同步抛 ENOTDIR（issue #10）。
  //   Promise executor 里的同步异常会直接崩进程 —— 必须返回结构化 spawnError，
  //   否则 selftest_all / scan_project 的 S14 会在特定 PATH 下先崩，掩盖真正的失败。
  //   Windows 上同类输入一般走异步 ENOENT，不强制 ENOTDIR 文案，只要求不崩溃。
  {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'foh-enotdir-'));
    try {
      const notADir = path.join(tmp, 'not-a-dir');
      writeFileSync(notADir, '');
      const r = await run('this-command-does-not-exist-xyz', [], {
        timeoutMs: 5000,
        env: { PATH: `/usr/bin:/bin${path.delimiter}${notADir}` },
      });
      const expectsEnotdir = process.platform !== 'win32';
      cases.push({
        id: 'U4b',
        name: '（负向）PATH 末尾为普通文件时返回 spawnError（Linux/macOS 含 ENOTDIR），不得崩溃',
        pass: r.ok === false && Boolean(r.spawnError) && (!expectsEnotdir || /ENOTDIR/.test(r.spawnError)),
        got: `ok=${r.ok} spawnError=${(r.spawnError ?? '').slice(0, 60)}`,
      });
    } finally {
      try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  // U5 归一化顺序：时间戳不能被行号规则吃掉（★ 曾导致指纹永远不命中）
  {
    const a = normalizeMessage('BUILD FAILED in 12s at 2026-01-02T03:04:05.678Z');
    const b = normalizeMessage('BUILD FAILED in 240s at 2026-11-30T19:44:01.002Z');
    cases.push({
      id: 'U5',
      name: '时间戳先于行号规则被归一化（否则指纹永远不命中）',
      pass: a === b && !a.includes(':04:05'),
      got: a,
    });
  }

  // U6 指纹：换路径换行号不变
  {
    const f = (t) => fingerprint({ stage: 'arkts', code: '00303083', message: t, filePattern: '.ets' });
    const x = f('ERROR File: /Users/a/p/Foo.ets:12:5 bad thing');
    const y = f('ERROR File: /home/b/q/Foo.ets:99:1 bad thing');
    cases.push({
      id: 'U6',
      name: '指纹对路径与行号不敏感',
      pass: x === y,
      got: `${x.slice(0, 8)} vs ${y.slice(0, 8)}`,
    });
  }

  // U7–U10 SDK 版本字面量分档（API 26 是格式分水岭，写错直接构建失败）
  {
    cases.push({
      id: 'U7',
      name: 'formatSdkVersion：API<26 用括号形态（旧规则 oldVersionReg）',
      pass: formatSdkVersion('5.0.5', '17') === '5.0.5(17)',
      got: formatSdkVersion('5.0.5', '17'),
    });
    cases.push({
      id: 'U8',
      name: 'formatSdkVersion：API=26 必须去掉括号（否则 new ApiVersion 抛非法版本）',
      pass: formatSdkVersion('26.0.0', '26') === '26.0.0',
      got: formatSdkVersion('26.0.0', '26'),
    });
    cases.push({
      id: 'U9',
      name: 'formatSdkVersion：API>26 同样纯点分（不回调成括号）',
      pass: formatSdkVersion('30.1.2', '30') === '30.1.2',
      got: formatSdkVersion('30.1.2', '30'),
    });
    cases.push({
      id: 'U10',
      name: '反证：API≥26 的输出不得过 oldVersionReg（该正则会把 major 截成单位数）',
      pass: !/^\s*([1-9].[0-9].[0-9])\s*\(\s*(\d+)\s*\)\s*$/.test(formatSdkVersion('26.0.0', '26')),
      got: `输出="${formatSdkVersion('26.0.0', '26')}"`,
    });
  }

  // ── U11/U12：等价替代（substitutes）语义 ──
  // 来自实测：V2（签名 SPKI）无 p12 口令必然 skip，而它是 critical，
  // 于是 Gate4 在"签名其实验过了"的情况下被判死锁。
  // 规则：声明 substitutes 的检查一旦 pass，被它替代的 skip 项不再阻断闸门，
  //       但仍要出现在 substitutedSkips 里（不许静默吞掉）。
  {
    const mk = (checks) => {
      const r = new ProbeReport({ schema: 't' });
      for (const c of checks) r.add(c);
      return r.summary();
    };
    const withSub = mk([
      { id: 'V2', status: 'skip', critical: true },
      { id: 'V2b', status: 'pass', critical: true, substitutes: ['V2'] },
    ]);
    cases.push({
      id: 'U11',
      name: 'critical 项 skip 但被已通过的等价项替代时，不阻断闸门且如实列出替代关系',
      pass: withSub.gateOpen === true
        && withSub.criticalSkipped.length === 0
        && withSub.substitutedSkips.length === 1
        && /V2←V2b/.test(withSub.substitutedSkips[0]),
      got: `gate=${withSub.gateOpen} skipped=${JSON.stringify(withSub.criticalSkipped)} sub=${JSON.stringify(withSub.substitutedSkips)}`,
    });

    // 反证：替代者自己没通过时，绝不能豁免 —— 否则"两个都没验"会被判成通过
    const subFailed = mk([
      { id: 'V2', status: 'skip', critical: true },
      { id: 'V2b', status: 'fail', critical: true, substitutes: ['V2'] },
    ]);
    cases.push({
      id: 'U12',
      name: '反证：替代者未通过时不得豁免（否则两项都没验会被判过）',
      pass: subFailed.gateOpen === false && subFailed.criticalSkipped.includes('V2'),
      got: `gate=${subFailed.gateOpen} skipped=${JSON.stringify(subFailed.criticalSkipped)}`,
    });
  }

  // ── U13–U17：SDK 多版本/多安装位置探测（API 20 安装后暴露的真实缺口）──
  // U13 候选清单：非空、全绝对路径、去重（错一个都会让兜底在某些机器上失效或误报）
  {
    const cands = defaultSdkCandidates();
    cases.push({
      id: 'U13',
      name: 'defaultSdkCandidates：非空、全部绝对路径、无重复',
      pass: cands.length > 0
        && cands.every((c) => path.isAbsolute(c))
        && new Set(cands).size === cands.length,
      got: `共 ${cands.length} 个：${cands.join(' | ')}`,
    });
  }

  // U14 本机实跑：必须解析出真实 SDK 根，且命中层级如实报告。
  // ★ 环境无关版（旧版硬编码"必须命中默认候选层"，是脆弱断言）：
  //   本机 PATH 里若有 hvigorw（DevEco 工具目录进 PATH），解析会合法命中
  //   「PATH 反推」层 —— 这恰是判据要的行为。断言只锁"解析成功 + 层级非空 +
  //   evidence 含层级清单"，不锁具体命中哪层；命中默认候选时才额外查候选留证。
  {
    const r = await resolveSdkRoot();
    const viaDefault = r.hitLayer?.includes('默认候选');
    cases.push({
      id: 'U14',
      name: 'resolveSdkRoot：解析到真实 SDK 根且命中层级如实报告（不锁具体层，环境无关）',
      pass: Boolean(r.resolved) && Boolean(r.hitLayer)
        && r.evidence.includes('OHOS_HOME')
        && (!viaDefault || (Array.isArray(r.candidateProbes) && r.candidateProbes.length > 0)),
      got: `resolved=${r.resolved} hitLayer=${r.hitLayer} 候选数=${r.candidateProbes.length}`,
    });
  }

  // ── U15–U18：SDK 元数据解析（合成夹具，环境无关）──
  //
  // ★ 旧版把断言钉在开发机路径上（/Applications/Deveco-Studio.app、~/Library/OpenHarmony/Sdk、
  //   ~/.ark-cli/runtime/sdk），换到 HarmonyOS PC 后 U15/U17/U18 全红 —— 而解析逻辑本身没错。
  //   断言测的应该是「给定布局 → 得到什么」，不是「测试机恰好装了哪几套 SDK」。
  //   改为 mkdtemp 合成三套布局（旧结构 20 / 新结构 24、26 / 空壳 28），任何机器结果一致。
  let sdkFixture = null;
  async function makeSdkFixture() {
    if (sdkFixture) return sdkFixture;
    const root = mkdtempSync(path.join(os.tmpdir(), 'foh-sdk-fixture-'));
    // 旧结构 20：只有 ets/oh-uni-package.json（无 sdk-pkg.json）
    await mkdir(path.join(root, '20', 'ets'), { recursive: true });
    await writeFile(path.join(root, '20', 'ets', 'oh-uni-package.json'),
      JSON.stringify({ apiVersion: 20, version: '6.0.0.47', displayName: 'Ets', path: 'ets' }));
    // 新结构 24 / 26：<api>/openharmony + <api>/sdk-pkg.json（字段嵌在 data 下）
    for (const [api, platform, build] of [[24, '6.1.1', '6.1.1.100'], [26, '26.0.0', '26.0.0.105']]) {
      await mkdir(path.join(root, String(api), 'openharmony'), { recursive: true });
      await writeFile(path.join(root, String(api), 'sdk-pkg.json'), JSON.stringify({
        meta: { version: '1.0.0' },
        data: {
          apiVersion: String(api),
          displayName: `HarmonyOS ${platform}`,
          platformVersion: platform,
          version: build,
        },
      }));
    }
    // 空壳 28：目录存在但没有元数据，不得产生结果
    await mkdir(path.join(root, '28'), { recursive: true });
    sdkFixture = root;
    return root;
  }

  // U15 旧结构：oh-uni-package.json 必须被识别，版本串分档正确，空壳不入库
  {
    const root = await makeSdkFixture();
    const v = await readSdkPkgVersions(root);
    const api20 = v.results.find((r) => String(r.apiVersion) === '20');
    const emptyShells = v.results.filter((r) => r.apiDir === '28');
    cases.push({
      id: 'U15',
      name: '旧结构 API 20 经 ets/oh-uni-package.json 识别，compatibleSdkVersion=6.0.0(20)，空壳目录不产生结果（合成夹具）',
      pass: api20?.kind === 'oh-uni'
        && api20.compatibleSdkVersion === '6.0.0(20)'
        && api20.platformVersion === '6.0.0'
        && api20.hasOpenHarmony === true
        && emptyShells.length === 0,
      got: `api20=${JSON.stringify(api20 && { c: api20.compatibleSdkVersion, p: api20.platformVersion, h: api20.hasOpenHarmony })} 空壳结果数=${emptyShells.length}`,
    });
  }

  // U16 反证：空目录与不存在的位置必须判否，不许命中
  {
    const emptyRoot = mkdtempSync(path.join(os.tmpdir(), 'foh-sdk-empty-'));
    const fake = await sdkRootHasContent(emptyRoot);
    const missing = await sdkRootHasContent('/no/such/path/xyz');
    const empty = await readSdkPkgVersions(emptyRoot);
    rmSync(emptyRoot, { recursive: true, force: true });
    cases.push({
      id: 'U16',
      name: '反证：空目录与不存在路径 sdkRootHasContent=false，readSdkPkgVersions 零结果',
      pass: fake === false && missing === false && empty.results.length === 0,
      got: `空壳=${fake} 不存在=${missing} 结果数=${empty.results.length}`,
    });
  }

  // U17 新结构回归：API 26 纯点分、API 24 括号形态（合成夹具，不依赖本机 SDK）
  {
    const root = await makeSdkFixture();
    const v = await readSdkPkgVersions(root);
    const a26 = v.results.find((r) => String(r.apiVersion) === '26');
    const a24 = v.results.find((r) => String(r.apiVersion) === '24');
    cases.push({
      id: 'U17',
      name: '新结构回归：API 26 纯点分、API 24 括号形态（合成夹具）',
      pass: a26?.compatibleSdkVersion === '26.0.0' && a24?.compatibleSdkVersion === '6.1.1(24)',
      got: `26=${a26?.compatibleSdkVersion} 24=${a24?.compatibleSdkVersion}`,
    });
  }

  // U18 跨根聚合：合成夹具的 20/24/26 必须全部收齐；真实候选根若含更低/更高版本也不误判
  {
    const root = await makeSdkFixture();
    const c = await collectSdkAcrossRoots(root);
    const apiList = c.versions.map((v) => Number(v.apiVersion));
    cases.push({
      id: 'U18',
      name: 'collectSdkAcrossRoots：跨根收齐 20/24/26，lowest≤20、highest≥26，每条都带 root 与版本串',
      pass: apiList.includes(20) && apiList.includes(24) && apiList.includes(26)
        && Number(c.lowest.apiVersion) <= 20 && Number(c.highest.apiVersion) >= 26
        && c.versions.every((v) => v.root && v.compatibleSdkVersion),
      got: `apis=${apiList.join(',')} lowest=${c.lowest?.apiVersion} highest=${c.highest?.apiVersion}`,
    });
    rmSync(root, { recursive: true, force: true });
    sdkFixture = null;
  }

  // U19 反证：传入不存在的首选根不得污染结果或抛异常，默认候选仍能正常收集。
  // ★ 旧版依赖「测试机默认候选中恰有 SDK」，在没装 SDK 的 Linux 上必红（U19 实测）。
  //   改为注入合成夹具：断言测的是「无效首选根被跳过」这条逻辑本身。
  {
    const root = await makeSdkFixture();
    const fake = '/no/such/preferred-root';
    const c = await collectSdkAcrossRoots(fake, { defaultRoots: [root] });
    const fakeLeaked = c.versions.some((v) => v.root === fake);
    const ok = Array.isArray(c.versions) && c.versions.length >= 3
      && !fakeLeaked
      && c.versions.every((v) => v.root === root);
    cases.push({
      id: 'U19',
      name: '反证：无效首选根被跳过，不崩溃、不混入结果（默认根用合成夹具注入）',
      pass: ok,
      got: `版本数=${c.versions.length}，含假根=${fakeLeaked}，roots=${c.roots.join(',')}`,
    });
    rmSync(root, { recursive: true, force: true });
    sdkFixture = null;
  }

  // U20 ★ 入口判断必须穿过符号链接（macOS /tmp→/private/tmp、Codex symlink 安装）
  //   旧写法不解析符号链接时，脚本会静默不执行却返回 exit=0 —— 最难排查的假成功。
  {
    let tmp = null; let link = null;
    try {
      tmp = mkdtempSync(path.join(os.tmpdir(), 'skill-entry-'));
      const real = path.join(tmp, 'x.mjs');
      writeFileSync(real, '');
      link = `${tmp}-link`;
      symlinkSync(tmp, link, 'junction');
      const moduleUrl = pathToFileURL(real).href;
      const hit = isCliEntry(moduleUrl, path.join(link, 'x.mjs'));
      const selfHit = isCliEntry(moduleUrl, real);
      const miss = isCliEntry(moduleUrl, path.join(tmp, 'other.mjs'));
      cases.push({
        id: 'U20',
        name: '入口判断穿过符号链接：via symlink 仍判为入口，别的路径不得误判',
        pass: hit === true && selfHit === true && miss === false,
        got: `viaLink=${hit} real=${selfHit} other=${miss}`,
      });
    } catch (e) {
      cases.push({
        id: 'U20',
        name: '入口判断穿过符号链接：via symlink 仍判为入口，别的路径不得误判',
        pass: false,
        got: `symlink 夹具创建失败：${e.message}`,
      });
    } finally {
      try { if (link) rmSync(link); } catch {}
      try { if (tmp) rmSync(tmp, { recursive: true, force: true }); } catch {}
    }
  }

  // ── U21/U22：package_config 解析（归档 graph 路径被脱敏后，这是唯一的权威来源）──
  {
    const cfgDir = path.resolve('/work/app/.dart_tool');
    const hosted = path.resolve(cfgDir, '..', '..', 'pub-cache with space', 'speech_to_text-7.5.0');
    const raw = JSON.stringify({
      packages: [
        { name: 'speech_to_text', rootUri: pathToFileURL(hosted).href },
        { name: 'local_plugin', rootUri: '../plugins/local_plugin' },
      ],
    });
    const m = parsePackageConfigMap(raw, cfgDir);
    cases.push({
      id: 'U21',
      name: 'package_config：file://（含百分号转义）与相对 rootUri 都解析成绝对目录',
      pass: m.get('speech_to_text') === hosted
        && m.get('local_plugin') === path.resolve(cfgDir, '../plugins/local_plugin'),
      got: `${m.get('speech_to_text')} | ${m.get('local_plugin')}`,
    });
  }
  {
    const m = parsePackageConfigMap('not json', '/work/app/.dart_tool');
    cases.push({
      id: 'U22',
      name: '负向：package_config 损坏时返回空表而不是抛异常（调用方必须自行报"找不到"）',
      pass: m.size === 0,
      got: `size=${m.size}`,
    });
  }

  // ── U23：P-242 OHOS 平台目录解析（module → .ohos；普通 → ohos）──
  {
    let tmp = null;
    try {
      tmp = mkdtempSync(path.join(os.tmpdir(), 'ohos-platform-'));
      const mod = path.join(tmp, 'mod');
      mkdirSync(path.join(mod, '.ohos'), { recursive: true });
      mkdirSync(path.join(mod, 'ohos'), { recursive: true });
      writeFileSync(path.join(mod, 'pubspec.yaml'), 'name: m\nflutter:\n  module:\n    ohosBundleName: x\n');
      const modDir = await resolveOhosPlatformDir(mod);

      const app = path.join(tmp, 'app');
      mkdirSync(path.join(app, '.ohos'), { recursive: true });
      mkdirSync(path.join(app, 'ohos'), { recursive: true });
      writeFileSync(path.join(app, 'pubspec.yaml'), 'name: a\n');
      const appDir = await resolveOhosPlatformDir(app);

      const fresh = path.join(tmp, 'fresh');
      mkdirSync(fresh, { recursive: true });
      writeFileSync(path.join(fresh, 'pubspec.yaml'), 'name: f\nflutter:\n  module:\n    ohosBundleName: y\n');
      const freshMod = await resolveOhosPlatformDir(fresh);

      cases.push({
        id: 'U23',
        name: 'P-242：module 优先 .ohos、普通工程优先 ohos，未生成的 module 仍落 .ohos（负向）',
        pass: modDir.rel === '.ohos' && appDir.rel === 'ohos'
          && freshMod.rel === '.ohos' && freshMod.exists === false,
        got: `mod=${modDir.rel} app=${appDir.rel} fresh=${freshMod.rel}/${freshMod.exists}`,
      });
    } finally {
      try { if (tmp) rmSync(tmp, { recursive: true, force: true }); } catch {}
    }
  }

  // U24 ★ $SHELL 可用性与归一化（真机事故：SHELL 指向不可执行路径时全部构建停在 ohpm install）
  {
    const env = { SHELL: '/nonexistent/sandbox/bash' };
    const fixed = normalizeShellEnv(env);
    let fakeOk = /* 占位 */ null;
    try {
      const tmp = mkdtempSync(path.join(os.tmpdir(), 'foh-shell-'));
      const fake = path.join(tmp, process.platform === 'win32' ? 'fakebash.cmd' : 'fakebash');
      writeFileSync(fake, 'not-a-binary\n', { mode: 0o755 });
      fakeOk = isUsableShell(fake);
      rmSync(tmp, { recursive: true, force: true });
    } catch { fakeOk = 'setup-failed'; }
    const posixOk = process.platform === 'win32'
      ? fixed.changed === false && fixed.shell === (process.env.ComSpec ?? null)
      : (() => {
          const untouched = normalizeShellEnv({ SHELL: '/bin/sh' });
          return isUsableShell('/bin/sh') === true
            && fixed.changed === true && fixed.shell === '/bin/sh' && env.SHELL === '/bin/sh'
            && untouched.changed === false && untouched.shell === '/bin/sh';
        })();
    cases.push({
      id: 'U24',
      name: '$SHELL 只在 POSIX 判定可执行并回退 /bin/sh；Windows 明确交给 ComSpec（负向：伪造 shell 不可用）',
      pass: posixOk
        && isUsableShell('/nonexistent/sandbox/bash') === false
        && isUsableShell('relative/sh') === false
        && fakeOk === false,
      got: `platform=${process.platform} fakeExec=${fakeOk} fixed=${fixed.changed}/${fixed.shell}`,
    });
  }

  // ── U25–U27：OHOS 引擎工件完整性（macOS 3.50.0 实测 404 的根因）──
  {
    let tmp = null;
    try {
      tmp = mkdtempSync(path.join(os.tmpdir(), 'ohos-artifacts-'));
      const sdk = path.join(tmp, 'flutter');
      for (const mode of ['ohos-arm64', 'ohos-arm64-profile', 'ohos-arm64-release']) {
        mkdirSync(path.join(sdk, 'bin', 'cache', 'artifacts', 'engine', mode), { recursive: true });
        writeFileSync(path.join(sdk, 'bin', 'cache', 'artifacts', 'engine', mode, 'flutter.har'), 'har');
      }
      mkdirSync(path.join(sdk, 'bin', 'cache'), { recursive: true });
      mkdirSync(path.join(sdk, 'bin', 'internal'), { recursive: true });
      writeFileSync(path.join(sdk, 'bin', 'cache', 'flutter.version.json'),
        JSON.stringify({ frameworkVersion: '3.50.0+ohos-1.0.0' }));
      const cfg = path.join(sdk, 'bin', 'internal', 'dart-sdk-url.ohos');
      writeFileSync(cfg, 'ohos-arm64-release/artifacts.zip:https://example.com/3.50.0%2Bohos-1.0.0/a.zip\n');

      const good = await ohosArtifactStatus(sdk);
      cases.push({
        id: 'U25',
        name: 'ohosArtifactStatus：三档 har 齐全 + 单层 %2B 时判完整（macOS 正常态）',
        pass: good.complete === true && good.missing.length === 0 && good.brokenUrls.length === 0,
        got: `complete=${good.complete} missing=${good.missing.length} broken=${good.brokenUrls.length}`,
      });

      rmSync(path.join(sdk, 'bin', 'cache', 'artifacts', 'engine', 'ohos-arm64-release', 'flutter.har'));
      const missing = await ohosArtifactStatus(sdk);
      cases.push({
        id: 'U26',
        name: '反证：缺 release har 必须判不完整并点名缺失项（不得只看目录存在）',
        pass: missing.complete === false && missing.missing.some((m) => m.mode === 'ohos-arm64-release'),
        got: `complete=${missing.complete} missing=${missing.missing.map((m) => m.mode).join(',')}`,
      });

      writeFileSync(cfg, 'ohos-arm64-release/artifacts.zip:https://example.com/3.50.0%252Bohos-1.0.0/a.zip\n');
      const broken = await ohosArtifactStatus(sdk);
      writeFileSync(path.join(sdk, 'bin', 'cache', 'flutter.version.json'),
        JSON.stringify({ frameworkVersion: '3.47.9-ohos-1.0.0' }));
      const noPlus = await ohosArtifactStatus(sdk);
      cases.push({
        id: 'U27',
        name: '反证：版本含 + 且 URL 用 %252B 才判双重编码；无 + 的版本不误报',
        pass: broken.brokenUrls.length === 1 && noPlus.brokenUrls.length === 0,
        got: `broken=${broken.brokenUrls.length} noPlus=${noPlus.brokenUrls.length}`,
      });
    } finally {
      try { if (tmp) rmSync(tmp, { recursive: true, force: true }); } catch {}
    }
  }

  // ── U28：resolveTool 必须能命中 SDK Manager 的版本目录（macOS 无 default/ 层）──
  {
    let tmp = null;
    try {
      tmp = mkdtempSync(path.join(os.tmpdir(), 'foh-tool-'));
      const sdk = path.join(tmp, 'sdk');
      const probe = 'foh-probe-tool-xyz';
      const bin = path.join(sdk, '26', 'toolchains', process.platform === 'win32' ? `${probe}.cmd` : probe);
      mkdirSync(path.dirname(bin), { recursive: true });
      writeFileSync(bin, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n');
      const found = await resolveTool(probe, {
        sdkRoot: sdk,
        devecoRoot: path.join(tmp, 'no-deveco'),
      });
      const missing = await resolveTool(probe, {
        sdkRoot: path.join(tmp, 'empty'),
        devecoRoot: path.join(tmp, 'no-deveco'),
      });
      const winPick = choosePathHit(['C:\\tools\\ohpm', 'C:\\tools\\ohpm.bat'], 'win32');
      cases.push({
        id: 'U28',
        name: 'resolveTool：枚举 sdkRoot/<api>/toolchains，Windows 命中 .cmd/.bat；PATH 多命中选择可执行 wrapper（负向：不存在时 not-found）',
        pass: found.path === bin && found.source === 'deveco-builtin'
          && missing.path === null && missing.source === 'not-found'
          && winPick === 'C:\\tools\\ohpm.bat',
        got: `found=${found.path} missing=${missing.path} winPick=${winPick}`,
      });
    } finally {
      try { if (tmp) rmSync(tmp, { recursive: true, force: true }); } catch {}
    }  }

  // ── U29：har 缺失按用途分级 + 接受 ohos-x64（评审 P3）──
  {
    let tmp = null;
    try {
      tmp = mkdtempSync(path.join(os.tmpdir(), 'ohos-artifacts-x64-'));
      const sdk = path.join(tmp, 'flutter');
      const engine = path.join(sdk, 'bin', 'cache', 'artifacts', 'engine');
      // x64 PC：debug/release 下载的是 ohos-x64-*，profile 完全没下载
      for (const mode of ['ohos-x64', 'ohos-x64-release']) {
        mkdirSync(path.join(engine, mode), { recursive: true });
        writeFileSync(path.join(engine, mode, 'flutter.har'), 'har');
      }
      mkdirSync(path.join(sdk, 'bin', 'cache'), { recursive: true });
      mkdirSync(path.join(sdk, 'bin', 'internal'), { recursive: true });
      writeFileSync(path.join(sdk, 'bin', 'cache', 'flutter.version.json'),
        JSON.stringify({ frameworkVersion: '3.50.0+ohos-1.3.2' }));
      writeFileSync(path.join(sdk, 'bin', 'internal', 'dart-sdk-url.ohos'),
        'ohos-x64-release/artifacts.zip:https://example.com/3.50.0%2Bohos-1.3.2/a.zip\n');

      const x64Only = await ohosArtifactStatus(sdk);
      rmSync(path.join(engine, 'ohos-x64', 'flutter.har'));
      const noDebug = await ohosArtifactStatus(sdk);
      cases.push({
        id: 'U29',
        name: 'har 分级：ohos-x64 算已下载；缺 profile 只进 missingOptional（不阻塞），缺 debug 才进 missingCritical（负向）',
        pass: x64Only.criticalComplete === true && x64Only.complete === false
          && x64Only.missingCritical.length === 0
          && x64Only.missingOptional.length === 1 && x64Only.missingOptional[0].tier === 'profile'
          && noDebug.criticalComplete === false
          && noDebug.missingCritical.some((m) => m.tier === 'debug'),
        got: `x64Only=critical:${x64Only.criticalComplete}/complete:${x64Only.complete}/opt:${x64Only.missingOptional.map((m) => m.tier).join(',')} noDebug=critical:${noDebug.criticalComplete}/missing:${noDebug.missingCritical.map((m) => m.mode).join(',')}`,
      });
    } finally {
      try { if (tmp) rmSync(tmp, { recursive: true, force: true }); } catch {}
    }
  }


  // ── U30–U33：codegen 缺失检测（干净 clone 上 build_runner 产物不存在）──
  // 真实事故（2026-11-30 发布仓库回环）：vernet 的 drift/freezed/injectable 生成文件
  // 被 .gitignore 排除，clone 后 flutter build hap 报 part 文件缺失；pub get 不生成它们。
  {
    const src = [
      "part 'a.g.dart';",
      'part "b.freezed.dart";',
      "  part 'c.g.dart'; ",
      "part of 'owner.dart';",
      "// part 'commented.g.dart';",
      "import 'dart:async';",
    ].join('\n');
    const got = extractPartDirectives(src);
    cases.push({
      id: 'U30',
      name: 'extractPartDirectives 只取 part 指令：单/双引号、缩进都认；part of 与注释行不误报',
      pass: got.length === 3 && got.includes('a.g.dart') && got.includes('b.freezed.dart')
        && got.includes('c.g.dart') && !got.some((x) => x.includes('owner') || x.includes('commented')),
      got: JSON.stringify(got),
    });
  }

  // U31 合成工程：缺失 part 必须被点名，已存在的、非 part 的文件不计
  {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'foh-codegen-'));
    try {
      await mkdir(path.join(tmp, 'lib', 'model'), { recursive: true });
      await writeFile(path.join(tmp, 'lib', 'model', 'a.dart'),
        "part 'a.g.dart';\npart 'a.freezed.dart';\npart 'present.g.dart';\npart of 'x.dart';\n// part 'ignored.g.dart';\n");
      await writeFile(path.join(tmp, 'lib', 'model', 'present.g.dart'), '// generated\n');
      await mkdir(path.join(tmp, 'lib', 'sub'), { recursive: true });
      await writeFile(path.join(tmp, 'lib', 'sub', 'b.dart'), "part '../model/a.g.dart';\n");
      const r = await findMissingGeneratedParts(tmp);
      const parts = r.missing.map((x) => x.part).sort();
      cases.push({
        id: 'U31',
        name: 'findMissingGeneratedParts：缺失的 part 全被点名（含 ../ 相对路径），已存在/part of/注释不误报',
        pass: r.scanned === 3 && r.parts === 4 && parts.length === 2
          && parts.includes(path.join('lib', 'model', 'a.g.dart'))
          && parts.includes(path.join('lib', 'model', 'a.freezed.dart'))
          && !parts.some((x) => x.includes('present.g.dart') || x.includes('ignored')),
        got: `scanned=${r.scanned} parts=${r.parts} missing=${JSON.stringify(parts)}`,
      });
    } finally {
      try { rmSync(tmp, { recursive: true, force: true }); } catch {}
    }
  }

  // U32 判定三态：无需跑 / 可自动跑 / 无 build_runner 必须失败
  {
    const skip = decideCodegen({ hasBuildRunner: true, missing: [] });
    const run = decideCodegen({ hasBuildRunner: true, missing: [{ part: 'a.g.dart' }] });
    const fail = decideCodegen({ hasBuildRunner: false, missing: [{ part: 'a.g.dart' }] });
    cases.push({
      id: 'U32',
      name: 'decideCodegen 三态：无缺失=skip、缺失且有 build_runner=run、缺失且无 build_runner=fail（不许静默跳过）',
      pass: skip.action === 'skip' && run.action === 'run' && fail.action === 'fail',
      got: `skip=${skip.action} run=${run.action} fail=${fail.action}`,
    });
  }

  // U33 反证：没有 lib/ 的工程（纯插件壳/metadata 包）不得误判为"需要 codegen"
  {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'foh-codegen-empty-'));
    try {
      const r = await findMissingGeneratedParts(tmp);
      const d = decideCodegen({ hasBuildRunner: true, missing: r.missing });
      cases.push({
        id: 'U33',
        name: '反证：没有 lib/ 的工程扫描 0 个文件、0 缺失，判定 skip（不误伤非 Dart 工程）',
        pass: r.scanned === 0 && r.parts === 0 && r.missing.length === 0 && d.action === 'skip',
        got: `scanned=${r.scanned} parts=${r.parts} action=${d.action}`,
      });
    } finally {
      try { rmSync(tmp, { recursive: true, force: true }); } catch {}
    }
  }

  // U34 smooth_app 实测：`part 'package:<self>/...'` 必须映射到 lib/；外部包不误报
  {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'foh-codegen-pkg-'));
    try {
      await mkdir(path.join(tmp, 'lib', 'model'), { recursive: true });
      await writeFile(path.join(tmp, 'pubspec.yaml'), 'name: my_app\nversion: 1.0.0\n');
      await writeFile(path.join(tmp, 'lib', 'model', 'a.dart'),
        "part 'package:my_app/model/gen.dart';\npart 'package:other_pkg/x.dart';\n");
      await writeFile(path.join(tmp, 'lib', 'model', 'gen.dart'), '// generated\n');
      const r = await findMissingGeneratedParts(tmp);
      cases.push({
        id: 'U34',
        name: 'part 的 package: 自引用映射到 lib/（存在则不报），外部包 part 不当成本工程缺失',
        pass: r.parts === 2 && r.missing.length === 0,
        got: `parts=${r.parts} missing=${JSON.stringify(r.missing)}`,
      });
    } finally {
      try { rmSync(tmp, { recursive: true, force: true }); } catch {}
    }
  }

// ── U35：abortOn 命中即杀进程组（AGC 登录类交互命令不再挂满超时）──
  {
    const probe = 'process.stdout.write("READY\\n"); setTimeout(() => {}, 60000);';
    const aborted = await run(process.execPath, ['-e', probe], {
      timeoutMs: 8000,
      abortOn: /READY/,
    });
    const normal = await run(process.execPath, ['-e', 'console.log("DONE")'], {
      timeoutMs: 8000,
      abortOn: /READY/,
    });
    cases.push({
      id: 'U35',
      name: 'abortOn 命中输出即杀进程组并返回 aborted；未命中时不影响正常退出（负向）',
      pass: aborted.aborted === true && aborted.ok === false
        && /READY/.test(aborted.abortReason || '')
        && aborted.durationMs < 5000
        && normal.ok === true && normal.aborted === false && normal.timedOut === false
        && /DONE/.test(normal.stdout),
      got: `aborted=${aborted.aborted}/ok:${aborted.ok}/ms:${aborted.durationMs}/reason:${aborted.abortReason} normal=${normal.ok}/aborted:${normal.aborted}`,
    });
  }


  // ── U36/U37：Windows 包装器与二进制输出 ──
  {
    let tmp = null;
    try {
      tmp = mkdtempSync(path.join(os.tmpdir(), 'foh-cmd-'));
      const cmd = process.platform === 'win32'
        ? path.join(tmp, 'probe.cmd')
        : path.join(tmp, 'probe.sh');
      if (process.platform === 'win32') {
        writeFileSync(cmd, '@echo off\r\necho CMD_OK %~1\r\nexit /b 7\r\n');
      } else {
        writeFileSync(cmd, '#!/bin/sh\nprintf "CMD_OK %s\\n" "$*"\nexit 7\n', { mode: 0o755 });
      }
      const r = await run(cmd, ['hello world'], { timeoutMs: 10_000 });
      cases.push({
        id: 'U36',
        name: 'run() 能执行平台脚本入口：Windows .cmd 包装器不触发 EINVAL，参数与非零退出码原样保留',
        pass: r.code === 7 && r.ok === false && r.stdout.includes('CMD_OK hello world') && !r.spawnError,
        got: `code=${r.code} ok=${r.ok} out=${JSON.stringify(r.stdout.trim())} err=${r.spawnError ?? ''}`,
      });
    } finally {
      try { if (tmp) rmSync(tmp, { recursive: true, force: true }); } catch {}
    }
  }
  {
    const bytes = await run(process.execPath, ['-e', 'process.stdout.write(Buffer.from([0,128,255]))'], {
      timeoutMs: 10_000,
      encoding: 'buffer',
    });
    cases.push({
      id: 'U37',
      name: 'run(encoding=buffer) 保留任意字节（openssl DER 不经过 UTF-8 损坏）',
      pass: bytes.ok && Buffer.isBuffer(bytes.stdout) && bytes.stdout.equals(Buffer.from([0, 128, 255])),
      got: bytes.ok && Buffer.isBuffer(bytes.stdout) ? `bytes=${bytes.stdout.length} [${[...bytes.stdout]}]` : `ok=${bytes.ok}`,
    });
  }

  // ── U38–U40：Flutter SDK 来源优先级（用户指定 CPF-Flutter 优先）──
  {
    const cpf = {
      source: 'fvm:cpf/3.50.0+ohos-0.0.1-pre',
      version: '3.50.0',
      repositoryUrl: 'https://atomgit.com/CPF-Flutter/flutter_flutter.git',
      setup: false,
    };
    const cpfStable = {
      source: 'fvm:cpf/3.44.9+ohos-1.0.0',
      version: '3.44.9+ohos-1.0.0',
      repositoryUrl: 'unknown source',
      setup: true,
    };
    const legacy = {
      source: 'fvm:nutpi/3.50.0+ohos-1.0.0',
      version: '3.50.0+ohos-1.0.0',
      repositoryUrl: 'https://atomgit.com/oh-flutter/flutter_flutter.git',
      setup: true,
    };
    const cpfStableScore = flutterCandidateScore(cpfStable);
    const cpfScore = flutterCandidateScore(cpf);
    const legacyScore = flutterCandidateScore(legacy);
    cases.push({
      id: 'U38',
      name: 'CPF 来源优先：CPF stable > CPF pre > 旧 fork 已初始化 stable（用户来源偏好）',
      pass: isCpfFlutterSource(cpf) === true
        && isCpfFlutterSource(cpfStable) === true
        && isCpfFlutterSource(legacy) === false
        && cpfStableScore > cpfScore && cpfScore > legacyScore,
      got: `cpfStable=${cpfStableScore} cpfPre=${cpfScore} legacy=${legacyScore}`,
    });
  }
  {
    const lookalike = {
      source: 'fvm:notcpf/3.50.0+ohos-1.0.0',
      version: '3.50.0+ohos-1.0.0',
      repositoryUrl: 'https://atomgit.com/oh-flutter/flutter_flutter.git',
      setup: true,
    };
    cases.push({
      id: 'U39',
      name: '反证：非 CPF fork（含 notcpf 字样）不得误得 CPF 加分',
      pass: isCpfFlutterSource(lookalike) === false && flutterCandidateScore(lookalike) === 180,
      got: `isCpf=${isCpfFlutterSource(lookalike)} score=${flutterCandidateScore(lookalike)}`,
    });
  }
  {
    const cpf = {
      source: 'fvm:cpf/3.50.0+ohos-0.0.1-pre',
      version: '3.50.0',
      repositoryUrl: 'https://atomgit.com/CPF-Flutter/flutter_flutter.git',
      setup: true,
    };
    const pinnedLegacy = {
      source: 'fvm:nutpi/3.50.0+ohos-1.0.0',
      version: '3.50.0+ohos-1.0.0',
      repositoryUrl: 'https://atomgit.com/oh-flutter/flutter_flutter.git',
      setup: true,
    };
    const preferred = 'nutpi/3.50.0+ohos-1.0.0';
    cases.push({
      id: 'U40',
      name: '反证：工程 .fvmrc 显式 pin 的旧 fork 必须胜过全局 CPF 偏好',
      pass: flutterCandidateScore(pinnedLegacy, preferred) > flutterCandidateScore(cpf, preferred),
      got: `pinned=${flutterCandidateScore(pinnedLegacy, preferred)} cpf=${flutterCandidateScore(cpf, preferred)}`,
    });
  }

  // ── U41–U45：Linux 支持（2026-12-04 WSL2 x64 实测）──
  //
  // ★ Linux 不能只测「代码看起来对」：本机实测 Linux x64 可
  //   `flutter create --platforms ohos` + `flutter build hap --debug --no-codesign` 出包。
  //   但 Linux arm64 未验证，必须继续判红，防止把「可能行」写成支持。
  {
    const hostCases = [
      [{ platform: 'linux', arch: 'x64' }, 'cross-build', true, false],
      [{ platform: 'linux', arch: 'arm64' }, 'unsupported', false, true],
      [{ platform: 'darwin', arch: 'x64' }, 'unsupported', false, true],
      [{ platform: 'win32', arch: 'arm64' }, 'unsupported', false, true],
      [{ platform: 'darwin', arch: 'arm64' }, 'emulator', true, false],
      [{ platform: 'openharmony', arch: 'arm64' }, 'native-ohos', true, false],
    ];
    const bad = hostCases.filter(([inp, mode, ok, critical]) => {
      const r = classifyHost(inp);
      return r.mode !== mode || r.ok !== ok || r.critical !== critical;
    });
    cases.push({
      id: 'U41',
      name: 'classifyHost：Linux x64 = cross-build 放行；Linux arm64 / macOS x86 / Windows arm64 仍 unsupported（负例）',
      pass: bad.length === 0,
      got: bad.length
        ? `错：${bad.map(([i]) => `${i.platform}/${i.arch}→${JSON.stringify(classifyHost(i))}`).join(',')}`
        : `${hostCases.length} 例全对`,
    });
  }

  // U42 Linux Flutter 常见落点：~/sdk/flutter-ohos 必须进候选，且不混入别的 home
  {
    const home = '/home/alice';
    const roots = commonFlutterRoots({ home, platform: 'linux' });
    const foreign = commonFlutterRoots({ home: '/home/bob', platform: 'linux' });
    const expectOhos = path.join(home, 'sdk', 'flutter-ohos');
    const expectFlutter = path.join(home, 'sdk', 'flutter');
    cases.push({
      id: 'U42',
      name: 'commonFlutterRoots：Linux 合成 home 命中 ~/sdk/flutter-ohos 与 ~/sdk/flutter，且不混入别的 home（负例）',
      pass: roots.includes(expectOhos)
        && roots.includes(expectFlutter)
        && roots.includes('/usr/local/flutter')
        && new Set(roots).size === roots.length
        && !roots.some((r) => r.includes(path.join('/home/bob', 'sdk'))),
      got: `roots=${roots.join(' | ')} foreign=${foreign.join(' | ')}`,
    });
  }

  // U43 默认 SDK 候选必须按平台分流：Linux 不得再拿 macOS 的 ~/Library / /Applications 兜底
  {
    const home = '/home/alice';
    const linux = defaultSdkCandidates({ home, platform: 'linux' });
    const mac = defaultSdkCandidates({ home, platform: 'darwin' });
    const win = defaultSdkCandidates({ home, platform: 'win32' });
    const linuxCli = path.join(home, 'command-line-tools', 'sdk');
    const linuxDeveco = path.join(home, 'deveco-studio', 'sdk');
    cases.push({
      id: 'U43',
      name: 'defaultSdkCandidates：Linux 含 ~/command-line-tools/sdk 且不混入 macOS /Applications；macOS 反之（负例）',
      pass: linux.includes(linuxCli)
        && linux.includes(linuxDeveco)
        && !linux.includes('/Applications/DevEco-Studio.app/Contents/sdk')
        && mac.includes('/Applications/DevEco-Studio.app/Contents/sdk')
        && !mac.includes(linuxCli)
        && win.some((c) => /DevEco Studio[\\/]sdk$/i.test(c)),
      got: `linux=${linux.join(' | ')} mac=${mac.join(' | ')} win=${win.join(' | ')}`,
    });
  }

  // U44 候选排序：WSL 路径降权 + Windows PATHEXT 可启动项优先
  {
    const wsl = '/mnt/d/Program Files/Huawei/DevEco Studio/tools/ohpm/bin/ohpm';
    const native = '/home/alice/command-line-tools/bin/ohpm';
    const { ordered, deferredWsl } = orderToolCandidates({
      pathHits: [wsl, native],
      nativeCandidates: [{ path: '/home/alice/command-line-tools/ohpm/bin/ohpm', source: 'cli-sibling' }],
      platform: 'linux',
    });
    const posNative = ordered.findIndex((c) => c.path === native);
    const posCli = ordered.findIndex((c) => c.source === 'cli-sibling');
    const posWsl = ordered.findIndex((c) => c.path === wsl);
    // Windows `where ohpm` 会把 extensionless 脚本排在 .bat 前面；重排候选后
    // 必须仍优先 .bat，否则 spawn 必然失败。
    const winFirst = orderToolCandidates({
      pathHits: ['C:\\tools\\ohpm', 'C:\\tools\\ohpm.bat'],
      nativeCandidates: [],
      platform: 'win32',
    }).ordered[0]?.path;
    cases.push({
      id: 'U44',
      name: '候选排序：WSL /mnt 延后到原生候选之后；Windows 上 .bat 提到 extensionless 之前（负例）',
      pass: isWslWindowsPath(wsl, { platform: 'linux' }) === true
        && isWslWindowsPath(native, { platform: 'linux' }) === false
        && isWslWindowsPath('/mnt/c/x', { platform: 'darwin' }) === false
        && deferredWsl.length === 1
        && posNative === 0 && posCli > posNative && posWsl > posCli
        && winFirst === 'C:\\tools\\ohpm.bat',
      got: `deferred=${deferredWsl.length} order=${ordered.map((c) => `${c.source}:${c.path}`).join(' -> ')} winFirst=${winFirst}`,
    });
  }

  // U45 SDK 同级 CLI 布局：<TOOL_HOME>/bin/<tool> 必须命中；缺失时必须 not-found
  {
    let tmp = null;
    try {
      tmp = mkdtempSync(path.join(os.tmpdir(), 'foh-cli-sibling-'));
      const toolHome = path.join(tmp, 'command-line-tools');
      const sdk = path.join(toolHome, 'sdk');
      const probe = `foh-cli-probe-${process.pid}`;
      const bin = path.join(toolHome, 'bin', process.platform === 'win32' ? `${probe}.cmd` : probe);
      mkdirSync(path.dirname(bin), { recursive: true });
      writeFileSync(bin, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', { mode: 0o755 });
      const found = await resolveTool(probe, {
        sdkRoot: sdk,
        devecoRoot: path.join(tmp, 'no-deveco'),
      });
      const missing = await resolveTool(`${probe}-missing`, {
        sdkRoot: sdk,
        devecoRoot: path.join(tmp, 'no-deveco'),
      });
      cases.push({
        id: 'U45',
        name: 'resolveTool：从 sdkRoot 同级 bin/ 反推 Linux CLI 目录并命中；缺失时 not-found（负例）',
        pass: found.path === bin && found.source === 'cli-sibling'
          && missing.path === null && missing.source === 'not-found',
        got: `found=${found.path}/${found.source} missing=${missing.path}/${missing.source}`,
      });
    } finally {
      try { if (tmp) rmSync(tmp, { recursive: true, force: true }); } catch {}
    }
  }

  // U46 未传 sdkRoot 时必须从 DEVECO_SDK_HOME 反推 SDK toolchains：
  // patch_ohos 等调用方只传 cwd，Linux 上 hdc 只在 SDK 里，不能因此判缺失。
  {
    let tmp = null;
    const saved = {
      DEVECO_SDK_HOME: process.env.DEVECO_SDK_HOME,
      OHOS_SDK_HOME: process.env.OHOS_SDK_HOME,
      OHOS_HOME: process.env.OHOS_HOME,
    };
    try {
      tmp = mkdtempSync(path.join(os.tmpdir(), 'foh-env-sdk-'));
      const sdk = path.join(tmp, 'sdk');
      const probe = `foh-env-sdk-probe-${process.pid}`;
      const bin = path.join(sdk, 'default', 'openharmony', 'toolchains',
        process.platform === 'win32' ? `${probe}.cmd` : probe);
      mkdirSync(path.dirname(bin), { recursive: true });
      writeFileSync(bin, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', { mode: 0o755 });
      process.env.DEVECO_SDK_HOME = sdk;
      delete process.env.OHOS_SDK_HOME;
      delete process.env.OHOS_HOME;
      const found = await resolveTool(probe, { devecoRoot: path.join(tmp, 'no-deveco') });
      cases.push({
        id: 'U46',
        name: 'resolveTool：未传 sdkRoot 时从 DEVECO_SDK_HOME 反推 SDK toolchains（Linux hdc 场景）',
        pass: found.path === bin && found.source === 'deveco-builtin',
        got: `found=${found.path}/${found.source} tried=${found.tried.length}`,
      });
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      try { if (tmp) rmSync(tmp, { recursive: true, force: true }); } catch {}
    }
  }

  // ── U47–U49：WSL PATH 遮蔽（2026-12-04 实测 hvigor 00303312）──
  //
  // ★ 这是「doctor 全绿但构建失败」的那条缝：
  //   doctor 用 resolveTool 找原生 hvigorw，构建用 PATH 上的 hvigorw。
  //   两者不是同一个文件时，体检没有任何一项会红。
  {
    const win = '/mnt/d/Program Files/Huawei/DevEco Studio/tools/hvigor/bin/hvigorw';
    const native = '/home/alice/command-line-tools/bin/hvigorw';
    const both = classifyPathShadow({ platform: 'linux', which: { hvigorw: win, ohpm: '/mnt/d/x/ohpm' } });
    const clean = classifyPathShadow({ platform: 'linux', which: { hvigorw: native, ohpm: null } });
    const other = classifyPathShadow({ platform: 'win32', which: { hvigorw: 'C:\\x\\hvigorw.cmd' } });
    cases.push({
      id: 'U47',
      name: 'classifyPathShadow：Linux 上 /mnt 首个命中判遮蔽；原生路径与非 Linux 不误判（负例）',
      pass: both.ok === false && both.shadowed.length === 2
        && clean.ok === true && clean.shadowed.length === 0
        && other.ok === true,
      got: `both=${both.shadowed.map((x) => `${x.name}:${x.path}`).join(',')} clean=${clean.ok} other=${other.ok}`,
    });
  }

  // U48 linuxCliPathEnv：只前置确实含 hvigorw 的目录；已首位不重复插入
  {
    const present = new Set(['/home/alice/command-line-tools/bin/hvigorw']);
    const check = async (p) => present.has(p);
    const a = await linuxCliPathEnv({ platform: 'linux', home: '/home/alice', pathValue: '/usr/bin:/bin', fileCheck: check });
    const b = await linuxCliPathEnv({
      platform: 'linux', home: '/home/alice',
      pathValue: '/home/alice/command-line-tools/bin:/usr/bin', fileCheck: check,
    });
    const none = await linuxCliPathEnv({ platform: 'linux', home: '/home/alice', pathValue: '/usr/bin', fileCheck: async () => false });
    const mac = await linuxCliPathEnv({ platform: 'darwin', home: '/Users/alice', pathValue: '/usr/bin', fileCheck: async () => true });
    cases.push({
      id: 'U48',
      name: 'linuxCliPathEnv：含 hvigorw 的原生 bin 前置；已首位不重复；找不到不伪造；非 Linux 不动（负例）',
      pass: a.changed === true && a.env.PATH.startsWith('/home/alice/command-line-tools/bin:')
        && b.changed === false && b.env.PATH === undefined
        && none.changed === false && none.env.PATH === undefined
        && mac.changed === false,
      got: `a=${a.env.PATH ?? a.reason} b=${b.reason} none=${none.reason} mac=${mac.reason}`,
    });
  }

  // U49 sdkRoot 同级反推 bin：/opt/tools/sdk → /opt/tools/bin；非 sdk 结尾不截断
  {
    const dirs = linuxCliBinCandidates({ sdkRoot: '/opt/tools/sdk', home: '/home/alice' });
    const other = linuxCliBinCandidates({ sdkRoot: '/opt/tools/other', home: '/h' });
    cases.push({
      id: 'U49',
      name: 'linuxCliBinCandidates：sdkRoot 同级反推 /opt/tools/bin，非 sdk 结尾不截断（负例）',
      pass: dirs[0] === '/opt/tools/bin'
        && dirs.includes('/home/alice/command-line-tools/bin')
        && other[0] === '/opt/tools/other/bin',
      got: `dirs=${dirs.join(' | ')} other0=${other[0]}`,
    });
  }

  // U50 cmd 参数白名单：逃逸串与元字符必须拒绝，正常值放行
  {
    const bad = [
      'ohos-arm64" & whoami & rem "',
      'x&whoami',
      'a|b',
      'a^b',
      'a%b%',
      'a\rb',
      'a\nb',
    ];
    let rejected = 0;
    let lastErr = '';
    for (const v of bad) {
      try { assertSafeCommandArg(v); } catch (e) { rejected += 1; lastErr = e.message; }
    }
    let okPass = false;
    try { assertSafeCommandArg('ohos-arm64'); okPass = true; } catch { okPass = false; }
    cases.push({
      id: 'U50',
      name: 'assertSafeCommandArg：cmd 逃逸字符（" & | ^ % 换行）一律拒绝，正常值放行（负例）',
      pass: rejected === bad.length && okPass === true,
      got: `rejected=${rejected}/${bad.length} okPass=${okPass} last=${lastErr}`,
    });
  }

  // U51 run() 对 ComSpec 注入参数返回结构化失败而不是抛异常（仅 Windows 批处理受管）
  {
    let r = null;
    if (process.platform === 'win32') r = await run('npm.cmd', ['--x', 'a"&whoami&rem"'], { timeoutMs: 5000 });
    const pass = process.platform === 'win32'
      ? Boolean(r && r.ok === false && String(r.spawnError ?? '').startsWith('unsafe-arg:'))
      : true;
    cases.push({
      id: 'U51',
      name: 'run()：Windows 批处理收到 cmd 元字符时返回 spawnError=unsafe-arg（负例；非 Windows 跳过）',
      pass,
      got: process.platform === 'win32'
        ? `ok=${r.ok} spawnError=${String(r.spawnError ?? '').slice(0, 90)}`
        : 'skipped(non-win32)',
    });
  }

  // U52 bundleName 白名单：设备侧命令注入串必须拒绝
  {
    const bad = ['x$(id)', 'a;id', 'a|id', 'a b', 'a"b', '../x', '', '1abc'];
    let rejected = 0;
    let lastErr = '';
    for (const v of bad) {
      try { assertBundleName(v); } catch (e) { rejected += 1; lastErr = e.message; }
    }
    const good = ['com.demo.app', 'com.demo.app_1', 'ohos.expert.l4_hybrid_module'];
    let okAll = true;
    for (const v of good) { try { if (assertBundleName(v) !== v) okAll = false; } catch { okAll = false; } }
    cases.push({
      id: 'U52',
      name: 'assertBundleName：命令替换/分隔符/空格/空串/数字开头一律拒绝，合法包名放行（负例）',
      pass: rejected === bad.length && okAll,
      got: `rejected=${rejected}/${bad.length} okAll=${okAll} last=${lastErr}`,
    });
  }

  // U53 faultlog 文件名白名单：路径穿越与注入必须拒绝
  {
    const bad = ['../../etc/passwd', 'a/b', 'x;id', '..', '.', 'a b', ''];
    let rejected = 0;
    let lastErr = '';
    for (const v of bad) {
      try { assertFaultLogName(v); } catch (e) { rejected += 1; lastErr = e.message; }
    }
    const good = assertFaultLogName('cppcrash-com.demo.app-20261204.log');
    cases.push({
      id: 'U53',
      name: 'assertFaultLogName：路径穿越/分隔符/空白一律拒绝，合法日志名放行（负例）',
      pass: rejected === bad.length && good === 'cppcrash-com.demo.app-20261204.log',
      got: `rejected=${rejected}/${bad.length} good=${good} last=${lastErr}`,
    });
  }

  // U54 safeWriteFile：普通文件可写，符号链接目标必须拒绝（Windows 无权限建链接时跳过）
  {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'swf-'));
    let okRegular = false;
    let linkRejected = null;
    try {
      const dst = path.join(tmp, 'a', 'b.txt');
      const writtenPath = await safeWriteFile(dst, 'hello', { root: tmp });
      okRegular = writtenPath === path.resolve(dst) && (await readFile(dst, 'utf8')) === 'hello';
      const outside = path.join(os.tmpdir(), 'swf-outside-' + process.pid + '.txt');
      const link = path.join(tmp, 'link.txt');
      try {
        symlinkSync(outside, link);
        try { await safeWriteFile(link, 'x', { root: tmp }); linkRejected = false; }
        catch { linkRejected = true; }
      } catch { linkRejected = null; } // EPERM：Windows 非开发者模式
    } finally {
      try { rmSync(tmp, { recursive: true, force: true }); } catch {}
    }
    cases.push({
      id: 'U54',
      name: 'safeWriteFile：普通路径写入成功，符号链接目标拒绝（无建链接权限时跳过该半条）',
      pass: okRegular && linkRejected !== false,
      got: `okRegular=${okRegular} linkRejected=${linkRejected}`,
    });
  }

  // U55 isPathInside / safeWriteFile 包含性：../ 与绝对路径必须拒绝
  {
    const root = path.resolve('/home/u/app');
    const inside = isPathInside(root, path.join(root, 'a', 'b'));
    const dotdot = isPathInside(root, path.join(root, '..', 'x'));
    const same = isPathInside(root, root);
    let escaped = 0;
    for (const rel of ['../x.txt', '../../y/z.txt']) {
      try { await safeWriteFile(path.join(root, rel), 'x', { root }); } catch { escaped += 1; }
    }
    cases.push({
      id: 'U55',
      name: 'isPathInside/safeWriteFile：../ 逃逸与 root 自身拒绝，root 内子路径放行（负例）',
      pass: inside === true && dotdot === false && same === false && escaped === 2,
      got: `inside=${inside} dotdot=${dotdot} same=${same} escaped=${escaped}`,
    });
  }

  // U56 redactEnv：敏感键默认剥离，白名单与运行必需键保留
  {
    const r = redactEnv({
      PATH: '/bin', HOME: '/h', ComSpec: 'cmd.exe',
      OHOS_P12_PASSWORD: 'p', GITHUB_TOKEN: 't', MY_SECRET: 's', SSH_KEY: 'k', NORMAL: 'n',
    }, { allowKeys: ['GITHUB_TOKEN'] });
    const pass = r.env.PATH === '/bin' && r.env.HOME === '/h' && r.env.ComSpec === 'cmd.exe'
      && r.env.NORMAL === 'n' && r.env.GITHUB_TOKEN === 't'
      && !('OHOS_P12_PASSWORD' in r.env) && !('MY_SECRET' in r.env) && !('SSH_KEY' in r.env)
      && r.removed.includes('OHOS_P12_PASSWORD') && r.removed.includes('SSH_KEY');
    cases.push({
      id: 'U56',
      name: 'redactEnv：PASSWORD/TOKEN/SECRET/_KEY 默认剥离，PATH/HOME/ComSpec 与 allowKeys 保留（负例）',
      pass,
      got: `removed=${r.removed.join(',')} kept=${Object.keys(r.env).join(',')}`,
    });
  }

  // U57 run()：子进程默认看不到 OHOS_P12_PASSWORD，allowEnvKeys 显式放行才可见
  {
    const script = 'process.stdout.write(String(process.env.OHOS_P12_PASSWORD))';
    const a = await run(process.execPath, ['-e', script], {
      env: { OHOS_P12_PASSWORD: 'demo-p12-password' }, timeoutMs: 15_000,
    });
    const b = await run(process.execPath, ['-e', script], {
      env: { OHOS_P12_PASSWORD: 'demo-p12-password' }, allowEnvKeys: ['OHOS_P12_PASSWORD'], timeoutMs: 15_000,
    });
    const sawA = String(a.stdout).trim();
    const sawB = String(b.stdout).trim();
    cases.push({
      id: 'U57',
      name: 'run()：默认剥离 OHOS_P12_PASSWORD（子进程读到 undefined），allowEnvKeys 显式放行才可见（负例）',
      pass: a.ok && b.ok && sawA === 'undefined' && sawB === 'demo-p12-password',
      got: `default=${sawA} allowed=${sawB}`,
    });
  }

  return cases;
}

export default {
  ARTIFACTS, DEFAULT_TIMEOUT_MS, HOME,
  isUsableShell, normalizeShellEnv,
  probePlatform, run, headLines, evidenceFromRun,
  exists, isDir, isFile, readText, readJson, walk, ensureDir, writeJson,
  detectFlutterModule, resolveOhosPlatformDir,
  sha1, normalizeMessage, fingerprint,
  ProbeReport, resolveSdkRoot, readSdkPkgVersions, formatSdkVersion,
  defaultSdkCandidates, sdkRootHasContent, collectSdkAcrossRoots,
  resolveTool, resolveFlutter, commonFlutterRoots, isWslWindowsPath, partitionPathHits, orderToolCandidates,
  classifyPathShadow, linuxCliBinCandidates, linuxCliPathEnv,
  isCpfFlutterSource, flutterCandidateScore, ohosArtifactStatus,
  emit, parseArgs, main, runUtilsSelfTest, isCliEntry,
  parsePackageConfigMap, findPubCachePackageDir, resolvePackageSourceDir,
  assertSafeCommandArg, assertBundleName, assertFaultLogName, safeWriteFile, isPathInside, redactEnv,
  extractPartDirectives, findMissingGeneratedParts, decideCodegen,
};

// 允许直接 `node scripts/shared/utils.mjs --self-test`
if (isCliEntry(import.meta.url)) {
  if (process.argv.includes('--self-test')) {
    // 协议识别（FFI / Pigeon / MethodChannel）是与 utils 同层的公共判据，
    // 并入同一出口汇总，避免再开一个脚本、也让"协议判错"和"底层工具错"一起红。
    const { runPluginProtocolSelfTest } = await import('./plugin-protocol.mjs');
    // FFI / Pigeon 的生成器同属"公共判据层"：它们不读写工程，只做纯函数渲染与校验，
    // 与 protocol 判据是同一条链上的上下游（判错协议 → 套错模板），必须一起验。
    const { runFfiGenSelfTest } = await import('./ffi-gen.mjs');
    const { runPigeonGenSelfTest } = await import('./pigeon-gen.mjs');
    const cases = [
      ...(await runUtilsSelfTest()),
      ...runPluginProtocolSelfTest(),
      ...(await runFfiGenSelfTest()),
      ...runPigeonGenSelfTest(),
    ];
    const failed = cases.filter((c) => !c.pass);
    await emit({
      schema: 'flutter-ohos-expert/utils-selftest@1',
      ok: failed.length === 0,
      assertions: cases.length,
      pass: cases.length - failed.length,
      // ★ 必须显式输出 fail：selftest_all 的归一化读不到 fail 字段时会默认 0，
      //   曾把 ok=false 的 utils 洗白成"全绿"（19 条里 1 条红，汇总却 exit=0）。
      fail: failed.length,
      failures: failed,
      results: cases,
    }, { exitCode: failed.length === 0 ? 0 : 2 });
  }
}