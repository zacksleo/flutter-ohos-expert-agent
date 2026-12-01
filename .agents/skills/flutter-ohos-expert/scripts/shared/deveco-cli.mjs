/**
 * shared/deveco-cli.mjs — `devecocli` 的探测与安装（阶段 1 自愈能力的底座）
 *
 * 为什么需要这个模块：
 *   鸿蒙侧的签名、打包、装机、看日志**都在 `devecocli` 里**（本 Skill 不重实现）。
 *   但 `devecocli` 不是 DevEco Studio 的附属品，它是独立的 npm 全局包
 *   `@deveco/deveco-cli`。只装过 DevEco Studio 的机器上**它不存在**。
 *   于是"前置检查发现没有 → 用户卡住"成了最常见的第一道坎，
 *   而这道坎本来是可以自动跨过去的。
 *
 * 三条硬规则（都来自实测，不是洁癖）：
 *
 *   ① **探测只读**。`detect()` 绝不安装、绝不改任何文件。
 *      环境探测被调用在任何阶段，一旦带副作用，"跑一次 doctor 就偷偷装了个全局包"
 *      是不可接受的 —— 用户可能只是在体检别人的机器。
 *
 *   ② **安装必须显式**。只有 `install()` 才动手，且只在 `doctor --fix` 或
 *      用户明确要求时调用。安装是"改变这台机器"，不是"读一下这台机器"。
 *
 *   ③ **不用 sudo**。绝不 sudo / 绝不改全局 npm prefix 指向系统目录。
 *      全局目录不可写时如实报"需要你手动处理"，而不是提权硬装 ——
 *      提权装出来的东西归属 root，后续 `devecocli update` 自己会失败，
 *      留下一个"装好了但更新不了"的僵局，比没装更难查。
 */

import path from 'node:path';
import os from 'node:os';
import { exists, isFile, run, headLines, choosePathHit } from './utils.mjs';

/** npm 包名与可执行名。写死在这里，避免各处字符串漂移。 */
export const DEVECO_CLI_PKG = '@deveco/deveco-cli';
export const DEVECO_CLI_BIN = 'devecocli';

/**
 * 自动安装的默认超时（毫秒）。
 *
 * ★ 这个数只能来自测量。实测（2026-11-12，空前缀、无 npm 缓存）：
 *   `npm i -g @deveco/deveco-cli@stable` **138 秒、252 个包**。
 *   上一版写 180s 且注释是「实测远小于此」—— 纯属没量就写，138 对 180 已经贴脸，
 *   网络稍慢就撞超时，而超时的表现是"安装失败"，会被误读成"这个包装不上"。
 *
 * 导出成常量是为了让断言能守住它（doctor D12）：改小即红，不需要靠人记得。
 */
export const INSTALL_DEFAULT_TIMEOUT_MS = 300_000;

/**
 * @typedef {object} DevecoCliInfo
 * @property {boolean} found        是否可用（能跑起来且报出版本）
 * @property {string|null} path     可执行文件绝对路径
 * @property {string} source        PATH | npm-global | npm-global-unresolved | not-found
 * @property {string|null} version  `devecocli --version` 的输出
 * @property {string} channel       stable | latest | unknown（从版本串推断）
 * @property {string[]} tried       探测过哪些位置
 * @property {string} evidence      给报告用的原始证据
 * @property {string[]} nextActions 不可用时的可执行补救建议
 */

/**
 * 探测 `devecocli`，**只读**。
 *
 * 三级查找：
 *   1. PATH（最常见的正常情形：`npm i -g` 后 shell 能找到）
 *   2. WorkBuddy 自带 node 的全局 bin（本仓库/本机实测的常见落点）
 *   3. npm 全局 prefix 下的 bin（跨 node 版本管理器时 PATH 里可能是另一个 node）
 *
 * ★ 为什么必须有第 2、3 级：`devecocli` 由**某个特定 node** 的 npm 安装。
 *   机器上同时有 WorkBuddy 内置 node、nvm、fvm 时，`which devecocli` 失败
 *   并不代表没装 —— 它可能装在另一个 node 的全局目录里。
 *   只查 PATH 会得出"没装"的假结论，进而触发一次多余的全局安装。
 *
 * @param {object} [opts]
 * @param {number} [opts.timeoutMs] 版本探测超时，默认 15s（Node CLI 首次启动较慢）
 * @param {string} [opts._testCandidatePath] 仅自检使用：绕过宿主 PATH，只探测一个隔离 fixture
 * @param {Function} [opts._run] 仅自检使用：替换命令执行器，断言没有误执行 CLI
 * @returns {Promise<DevecoCliInfo>}
 */
export async function detect(opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const runCommand = opts._run ?? run;
  const tried = [];

  // ★ 惰性探测：**命中就立即返回**，不把三级全跑完。
  //   实测教训：第一版先收集全部候选再逐个验证，PATH 明明已经命中，
  //   却仍去跑 `npm prefix -g`（Node 启动 + npm 初始化，单次 4~5s），
  //   总耗时 5.7s。而 doctor 在最开始就要调这个探测 —— 白白拖慢每一次体检。
  //   探测要"尽量快且尽量不全"，只在真的找不到时才付出更多代价。
  const tryCandidate = async (p, source) => {
    tried.push(p);
    if (!(await isFile(p))) return null;

    // ★★ 优先读 package.json 取版本，**不要**先跑 `--version`。
    //
    //   实测：`devecocli --version` 稳定耗时 **4.8s**（CPU 仅 12%，是在等网络）。
    //   `--help` 同样 4.8s。也就是说它**每次启动都要联网**才肯输出。
    //   而 doctor 在最开始就调这个探测 —— 一次体检白等 5 秒，且离线环境下
    //   可能直接超时被误判成"没装"。
    //
    //   npm 全局包的布局是固定的：<prefix>/bin/<name> → ../lib/node_modules/<pkg>/dist/cli.js。
    //   顺着软链或直接用 prefix 拼出 package.json，读 version 字段是**毫秒级**的，
    //   而且离线可用。只有读不到时才退回执行 --version。
    const pkgVersion = await readPkgVersion(p, runCommand);
    if (pkgVersion) {
      return {
        found: true,
        path: p,
        source,
        version: pkgVersion,
        channel: inferChannel(pkgVersion),
        // ★ 结构化字段，供断言直接判定"这次到底有没有执行 CLI"。
        //   上一版让断言去正则匹配 evidence 文案（/读 package\.json/），
        //   文案一改断言就失去意义 —— 检查项不该依赖人读文本。
        versionSource: 'package.json',
        executedCli: false,
        tried,
        evidence: [
          `resolved=${p}`,
          `source=${source}`,
          `version=${pkgVersion}（读 package.json，未执行 CLI）`,
          `★ 未跑 \`--version\`：实测该命令固定耗时 4.8s（启动即联网），体检路径上不值得每次都付这笔钱`,
        ].join('\n'),
        nextActions: [],
      };
    }

    // 兜底：文件存在但读不到 package.json（非标准布局 / 手工放置），才执行命令。
    // 只 `isFile` 命中不够：软链可能指向已删除的 dist/cli.js，
    // 那种"文件在但跑不起来"必须当成不可用，否则后续每条命令都以此为基础失败。
    const r = await run(p, ['--version'], { timeoutMs });
    if (!r.ok || !r.stdout.trim()) return { failed: `${p} → ${r.spawnError ?? `exit=${r.code}`} ${headLines(r.stderr || '', 2)}` };
    const version = r.stdout.trim().split(/\r?\n/)[0];
    return {
      found: true,
      path: p,
      source,
      version,
      channel: inferChannel(version),
      versionSource: 'cli-exec',
      executedCli: true,
      tried,
      evidence: [`resolved=${p}`, `source=${source}`, `version=${version}（执行 --version 获得）`, evidenceLine(r)].join('\n'),
      nextActions: [],
    };
  };

  const failures = [];

  // 自检注入点：只跑一个隔离 fixture，绝不读取或改动宿主真实安装。
  if (opts._testCandidatePath) {
    const fixture = String(opts._testCandidatePath);
    const hit = await tryCandidate(fixture, 'PATH');
    if (hit?.found) return hit;
    return {
      found: false,
      path: null,
      source: 'not-found',
      version: null,
      channel: 'unknown',
      versionSource: null,
      executedCli: false,
      tried,
      evidence: [
        '隔离 fixture 探测失败：',
        hit?.failed ?? `找不到可执行文件：${fixture}`,
      ].join('\n'),
      nextActions: [],
    };
  }

  // ① PATH
  const whichCmd = process.platform === 'win32' ? 'where' : 'which';
  const w = await runCommand(whichCmd, [DEVECO_CLI_BIN], { timeoutMs: 6_000 });
  if (w.ok && w.stdout.trim()) {
    const hit = await tryCandidate(choosePathHit(w.stdout.split(/\r?\n/)), 'PATH');
    if (hit?.found) return hit;
    if (hit?.failed) failures.push(hit.failed);
  } else {
    tried.push(`PATH: ${whichCmd} ${DEVECO_CLI_BIN} → 未命中`);
  }

  // ② WorkBuddy 内置 node 的全局 bin（实测落点，见工程记忆）
  const wbNodeRoot = path.join(os.homedir(), '.workbuddy', 'binaries', 'node');
  if (await exists(wbNodeRoot)) {
    const { readdir } = await import('node:fs/promises');
    let versions = [];
    try {
      versions = await readdir(path.join(wbNodeRoot, 'versions'));
    } catch { /* 目录结构变了就跳过，不算失败 */ }
    for (const v of versions) {
      const hit = await tryCandidate(path.join(wbNodeRoot, 'versions', v, 'bin', DEVECO_CLI_BIN), 'workbuddy-node');
      if (hit?.found) return hit;
      if (hit?.failed) failures.push(hit.failed);
    }
  }

  // ③ npm 全局 prefix 的 bin —— 只有前两级都没命中才走到这里（要付 npm 启动的代价）
  const npmR = await runCommand(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['prefix', '-g'], { timeoutMs: 10_000 });
  tried.push('npm prefix -g');
  if (npmR.ok && npmR.stdout.trim()) {
    const prefix = npmR.stdout.trim().split(/\r?\n/)[0];
    const hit = await tryCandidate(
      path.join(prefix, process.platform === 'win32' ? `${DEVECO_CLI_BIN}.cmd` : `bin/${DEVECO_CLI_BIN}`),
      'npm-global',
    );
    if (hit?.found) return hit;
    if (hit?.failed) failures.push(hit.failed);
  }

  // 走到这里说明全都没命中。分两种情况报，别混为一谈。
  if (failures.length > 0) {
    return {
      found: false,
      path: null,
      source: 'npm-global-unresolved',
      version: null,
      channel: 'unknown',
      versionSource: null,
      executedCli: false,
      tried,
      evidence: [
        '找到了文件但**无法执行**——这比"没装"更容易误判，必须单独报：',
        ...failures.map((f) => `  ${f}`),
        '',
        '常见原因：软链指向已删除的 dist/cli.js（升级中断）、或 node 运行时版本不匹配。',
      ].join('\n'),
      nextActions: [
        `npm i -g ${DEVECO_CLI_PKG}@stable --force`,
        `或删除残留后重装：rm -f "<上方的路径>" && npm i -g ${DEVECO_CLI_PKG}@stable`,
      ],
    };
  }

  return {
    found: false,
    path: null,
    source: 'not-found',
    version: null,
    channel: 'unknown',
    versionSource: null,
    executedCli: false,
    tried,
    evidence: [
      `${DEVECO_CLI_BIN} 未在以下位置找到：`,
      ...tried.map((t) => `  ${t}`),
      '',
      `说明：${DEVECO_CLI_PKG} 是独立的 npm 全局包，装 DevEco Studio 不会顺带装上它。`,
    ].join('\n'),
    nextActions: [
      `npm i -g ${DEVECO_CLI_PKG}@stable`,
      '或在本 Skill 里执行：node scripts/doctor.mjs --fix（会自动安装并复验）',
    ],
  };
}

/** 从版本串推断发布通道。`1.3.0-stable` 含 stable 后缀。 */
export function inferChannel(version) {
  const v = String(version ?? '');
  if (!v) return 'unknown';
  if (/stable/i.test(v)) return 'stable';
  if (/beta|alpha|rc/i.test(v)) return 'prerelease';
  return 'latest';
}

/**
 * 顺着 npm 全局包的软链布局读 `package.json` 的 version，**毫秒级、离线可用**。
 *
 * npm 全局安装的布局是稳定的：
 *   <prefix>/bin/<name>  →  ../lib/node_modules/<pkg>/dist/cli.js
 * 所以从可执行路径反推包根有两种情形：
 *   · 软链：解析 realpath 得到 .../lib/node_modules/<pkg>/dist/cli.js → 往上找到 package.json
 *   · 非软链（shim/脚本）：直接按 prefix 拼 lib/node_modules/@deveco/deveco-cli/package.json
 *
 * @param {string} exePath 可执行文件路径
 * @returns {Promise<string|null>} 版本号，读不到返回 null（调用方退回执行 --version）
 */
async function readPkgVersion(exePath, runCommand = run) {
  const { readFile, realpath } = await import('node:fs/promises');

  const tryRead = async (p) => {
    try {
      const raw = await readFile(p, 'utf8');
      const j = JSON.parse(raw);
      // 必须校验包名：同一棵 node_modules 里可能有别的包叫 package.json，
      // 读错了会把不相干的版本当成 devecocli 的版本 —— 那是"看起来成功"的错。
      if (j?.name === DEVECO_CLI_PKG && typeof j.version === 'string' && j.version) return j.version;
      return null;
    } catch { return null; }
  };

  // 情形 A：npm 全局 bin 的固定同级布局。
  //   Windows: <prefix>\devecocli.cmd + <prefix>\node_modules\@deveco\deveco-cli
  //   POSIX:   <prefix>/bin/devecocli + <prefix>/lib/node_modules/@deveco/deveco-cli
  const exeDir = path.dirname(exePath);
  const pkgParts = DEVECO_CLI_PKG.split('/');
  for (const packageJson of [
    path.join(exeDir, 'node_modules', ...pkgParts, 'package.json'),
    path.join(path.dirname(exeDir), 'lib', 'node_modules', ...pkgParts, 'package.json'),
  ]) {
    const v = await tryRead(packageJson);
    if (v) return v;
  }

  // 情形 B：解析软链，逐级向上找 package.json（最多 6 层，正常 2~3 层）
  let real = null;
  try { real = await realpath(exePath); } catch { /* 非软链或不可解析 */ }
  if (real) {
    let dir = path.dirname(real);
    for (let i = 0; i < 6; i += 1) {
      const v = await tryRead(path.join(dir, 'package.json'));
      if (v) return v;
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  }

  // 情形 C：按 npm 全局 prefix 布局直接拼。Windows 用 node_modules，POSIX 用 lib/node_modules；
  // 两边都试一次，兼容 nvm/fvm/Volta 等改变 prefix 的安装器。
  const npmR = await runCommand(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['prefix', '-g'], { timeoutMs: 10_000 });
  if (npmR.ok && npmR.stdout.trim()) {
    const prefix = npmR.stdout.trim().split(/\r?\n/)[0];
    for (const packageJson of [
      path.join(prefix, 'node_modules', ...DEVECO_CLI_PKG.split('/'), 'package.json'),
      path.join(prefix, 'lib', 'node_modules', ...DEVECO_CLI_PKG.split('/'), 'package.json'),
    ]) {
      const v = await tryRead(packageJson);
      if (v) return v;
    }
  }

  return null;
}

function evidenceLine(r) {
  const out = headLines(`${r.stdout}${r.stderr}`.trim(), 3);
  return out ? `output=${out}` : 'output=(empty)';
}

/**
 * 检查 npm 全局目录是否**当前用户可写**。
 *
 * ★ 这是决定"能不能自动装"的唯一依据。
 *   不可写时绝不提权：`sudo npm i -g` 装出来的包归 root，
 *   之后 `devecocli update` 以普通用户跑会失败，形成"装好了但更新不了"的僵局。
 *
 * @returns {Promise<{writable:boolean, prefix:string|null, reason:string}>}
 */
export async function probeGlobalWritable() {
  const npmR = await run(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['prefix', '-g'], { timeoutMs: 10_000 });
  if (!npmR.ok || !npmR.stdout.trim()) {
    return { writable: false, prefix: null, reason: '读不到 npm 全局 prefix（npm 不可用或超时）' };
  }
  const prefix = npmR.stdout.trim().split(/\r?\n/)[0];
  const { access, constants: C, statfs } = await import('node:fs/promises');
  let st;
  try {
    st = await statfs(prefix);
  } catch { /* statfs 在某些文件系统上不可用，退回 access 探测 */ }
  try {
    await access(prefix, C.W_OK);
  } catch {
    return {
      writable: false,
      prefix,
      reason: `全局 npm 目录不可写：${prefix}（通常是系统 node，需用户自行处理，本 Skill 不提权）`,
    };
  }
  if (st && typeof st.bavail === 'number' && typeof st.bsize === 'number') {
    const freeGb = (st.bavail * st.bsize) / 1024 / 1024 / 1024;
    if (freeGb < 0.5) {
      return { writable: false, prefix, reason: `全局目录剩余空间不足（${freeGb.toFixed(2)} GB）` };
    }
  }
  return { writable: true, prefix, reason: 'ok' };
}

/**
 * 安装 `devecocli`。**这是唯一会产生副作用的函数**，调用方必须是显式动作
 * （`doctor --fix` 或用户明确要求），不要在探测路径里调它。
 *
 * 安装策略：`npm i -g @deveco/deveco-cli@<channel>`
 *   - 默认 `stable` 而不是 `latest`：`latest` 实测为 1.3.12，`stable` 为 1.3.0-stable。
 *     stable 通道是官方标注的稳定线，自动安装不该把用户推到最新未验证版本。
 *   - `--no-fund --no-audit` 只是少两段无关输出，不改变结果。
 *
 * @param {object} [opts]
 * @param {'stable'|'latest'} [opts.channel] 默认 stable
 * @param {number} [opts.timeoutMs] 默认 300s
 *
 * ★ 超时别设小。实测（2026-11-12，冷前缀、无缓存）**耗时 138s、装了 252 个包**。
 *   原先默认 180s 且注释写"实测远小于此"—— 那是没量过就写的。138s vs 180s
 *   已经贴脸，网络稍慢就会撞超时，而超时的表现是"安装失败"，会被误读成"包不存在"。
 * @returns {Promise<{ok:boolean, channel:string, log:string, evidence:string, nextActions:string[]}>}
 */
export async function install(opts = {}) {
  const channel = opts.channel ?? 'stable';
  const timeoutMs = opts.timeoutMs ?? INSTALL_DEFAULT_TIMEOUT_MS;

  // 测试注入点：让自检能在"本机全局目录恰好可写"的情况下，
  // 依然验证"不可写时拒绝安装"这条分支。生产路径永远不传这个参数。
  const w = opts._forceUnwritable
    ? { writable: false, prefix: null, reason: '（测试注入）模拟全局目录不可写' }
    : await probeGlobalWritable();
  if (!w.writable) {
    return {
      ok: false,
      channel,
      log: '',
      evidence: [
        `放弃自动安装：${w.reason}`,
        `prefix=${w.prefix ?? '(unknown)'}`,
        '',
        '为什么不用 sudo 硬装：',
        '  root 所有的全局包，之后以普通用户跑 `devecocli update` 会失败，',
        '  形成"装好了但更新不了"的僵局 —— 比没装更难排查。',
      ].join('\n'),
      nextActions: [
        '把 npm 全局目录指到用户可写位置后重试：',
        '  npm config set prefix ~/.npm-global && export PATH="$HOME/.npm-global/bin:$PATH"',
        `  npm i -g ${DEVECO_CLI_PKG}@${channel}`,
      ],
    };
  }

  const args = ['i', '-g', `${DEVECO_CLI_PKG}@${channel}`, '--no-fund', '--no-audit'];
  const r = await run(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, { timeoutMs });

  const log = `${r.stdout}${r.stderr}`.trim();
  if (!r.ok) {
    return {
      ok: false,
      channel,
      log,
      evidence: [
        `命令：npm ${args.join(' ')}`,
        evidenceLine(r),
        `prefix=${w.prefix}`,
        '',
        '常见失败原因：',
        '  · 网络不可达（境内建议 `npm config set registry https://registry.npmmirror.com`）',
        '  · 权限不足（见上方"为什么不用 sudo"）',
        '  · 包名/通道不存在（确认 @deveco/deveco-cli 有该 dist-tag）',
      ].join('\n'),
      nextActions: [
        `手动确认可用版本：npm view ${DEVECO_CLI_PKG} version dist-tags`,
        `再手工安装：npm i -g ${DEVECO_CLI_PKG}@${channel}`,
      ],
    };
  }

  return {
    ok: true,
    channel,
    log,
    evidence: [
      `命令：npm ${args.join(' ')}`,
      `prefix=${w.prefix}`,
      headLines(log, 6),
    ].join('\n'),
    nextActions: [],
  };
}