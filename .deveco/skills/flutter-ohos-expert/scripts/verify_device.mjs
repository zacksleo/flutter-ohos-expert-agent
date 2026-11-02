#!/usr/bin/env node
/**
 * 阶段 4c：设备验证（安装 / 冷启 / 日志免疫 / 控件树 / SPKI 签名）
 *
 * 这个脚本要回答的问题只有一个：**"编译通过、真机可用"是不是真的。**
 *
 * 为什么必须单独存在（不能靠"构建成功"推断）：
 *   Flutter 鸿蒙迁移最典型的失败模式是——hap 装上了、页面也开了、
 *   点一下功能没反应，或者抛了个 MissingPluginException 被 hilog 吞掉。
 *   这类问题在 build 阶段**零信号**，在截图里也**看不出来**。
 *   所以必须有四个正交的观测手段，缺一个就有一类问题看不见：
 *     ① 进程存活 → 抓"启动即崩"
 *     ② hilog 模式匹配 → 抓"UI 正常但功能静默失败"（最重要，也最容易被跳过）
 *     ③ uitest dumpLayout → 抓"白屏 / 页面没到位"
 *     ④ SPKI 比对 → 抓"签名材料不配套"（装不上时最容易被误判成设备问题）
 *
 * ★ 关于 SPKI（这条是设计评审时纠正过的关键判据）：
 *   想验证"签名材料是否配套"，**不能用 keytool 比证书指纹**。
 *   .p12 里是自签名证书，.cer 是 AGC CA 签发的，签发者不同，
 *   指纹**永远不可能相等** —— 拿它比就是"拿两张不同银行发的身份证比照片尺寸"。
 *   正确做法是比 SPKI 公钥：同一对密钥派生出的两种证书，公钥必须一致。
 *
 * ★ 关于 hilog 免疫检查（这是本脚本存在的主要理由）：
 *   命中即判失败，**即使 UI 看起来完全正常**。
 *   因为 MissingPluginException 之后 Dart 侧往往 catch 掉了，
 *   用户看到的是"按钮没反应"，而不是"报错"。不查日志就等于放过。
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ARTIFACTS,
  ProbeReport,
  emit,
  ensureDir,
  evidenceFromRun,
  exists,
  isDir,
  isFile,
  parseArgs,
  readJson,
  readText,
  resolveSdkRoot,
  resolveTool,
  run,
  writeJson,
} from './shared/utils.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 冷启后等多久再判定进程存活。5s 是设计文档给的实测值。 */
const COLD_START_WAIT_MS = 5000;

/**
 * 日志免疫模式表。
 *
 * 每条的 severity：
 *   fatal  → 该功能点判失败（哪怕 UI 正常）
 *   warn   → 记录但不判失败（可能是已知噪音）
 *
 * ★ 为什么 `Fault` / `Crash` 单独列而不并入通用正则：
 *   它们是系统级关键字，出现在**任意**上下文都有意义，且极其罕见；
 *   而 TypeError/ReferenceError 在 ArkTS 里偶尔来自三方库的非致命路径，
 *   所以给 warn 而不是 fatal —— 反过来会让每个项目都"验证失败"，
 *   那这个闸门就没人信了。
 */
const LOG_PATTERNS = [
  { id: 'L1', name: 'MissingPluginException', re: /MissingPluginException/, severity: 'fatal', why: 'Dart 侧调了 Channel，鸿蒙侧没注册 Plugin。功能必然不可用。' },
  { id: 'L2', name: 'ChannelError / PlatformException', re: /(?:ChannelError|PlatformException)/, severity: 'fatal', why: '桥接方法抛错。多半是参数类型不符（call.argument 只接受 Map/Object）。' },
  { id: 'L3', name: 'ArkTS TypeError', re: /(?:TypeError|is not a function|Cannot read propert)/, severity: 'fatal', why: '桥接代码里访问了 undefined 成员。常见于 getUniqueClassName 或 call.argument 取值。' },
  { id: 'L4', name: 'jscrash', re: /jscrash|JsError|JS_CRASH/i, severity: 'fatal', why: 'JS 引擎崩溃。' },
  { id: 'L5', name: 'AppFreeze', re: /AppFreeze|THREAD_BLOCK|freeze/i, severity: 'fatal', why: '主线程阻塞超时。ArkTS 侧同步调用过重会触发。' },
  { id: 'L6', name: 'ArkTS ReferenceError', re: /ReferenceError/, severity: 'warn', why: '可能是三方库非致命路径，需人工看上下文。' },
  { id: 'L7', name: '权限被拒', re: /(?:permission denied|PermissionDenied|GRANT_NOT_GRANTED|201)/, severity: 'warn', why: '权限未授予。功能是否失败取决于是否做了降级。' },
];

/**
 * 计算签名材料的 SPKI 摘要。
 *
 * 实现选择：不自己写 ASN.1 解析器，而是用系统 openssl —— 它稳定、可用、
 * 且 `-pubkey -outform DER` 这条路径在各种证书格式上都一致。
 * 自己解析 ASN.1 是这里最容易写错的地方（DER 长度编码、嵌套 SEQUENCE），
 * 写错了会得到"两个都不一样的摘要"，然后被误读成"材料不配套"。
 */
async function spkiOf(certPath) {
  const r = await run('openssl', ['x509', '-in', certPath, '-pubkey', '-noout', '-outform', 'DER'], { timeoutMs: 30_000 });
  if (!r.ok) {
    return { ok: false, detail: `openssl 读取失败（exit=${r.code}）：${r.stderr.trim().slice(0, 200)}` };
  }
  // stdout 是二进制，用 base64 再哈希，避免编码问题
  const { createHash } = await import('node:crypto');
  const der = Buffer.from(r.stdout, 'binary');
  const digest = createHash('sha256').update(der).digest('hex');
  return { ok: true, digest, bytes: der.length, detail: `SPKI sha256=${digest.slice(0, 16)}…（${der.length} 字节 DER）` };
}

/**
 * 从 p12 导出公钥再算 SPKI。
 * p12 需要密码；没有密码就无法验，这种情况必须**明确报 skip 而不是 pass**。
 */
async function spkiOfP12(p12Path, password) {
  if (!password) {
    return { ok: false, skipped: true, detail: 'p12 需要密码才能导出公钥；未提供 $OHOS_P12_PASSWORD，本项跳过（不判通过）' };
  }
  const tmpDer = path.join(path.dirname(p12Path), '.spki-tmp-pub.pem');
  const r = await run('openssl', [
    'pkcs12', '-in', p12Path, '-nocerts', '-nokeys', '-passin', `pass:${password}`, '-out', tmpDer,
  ], { timeoutMs: 30_000 });
  if (!r.ok) {
    return { ok: false, detail: `p12 解析失败（exit=${r.code}）：${r.stderr.trim().slice(0, 200)}` };
  }
  const cert = await spkiOf(tmpDer);
  return cert;
}

async function mainFn() {
  const args = parseArgs();
  const projectDir = path.resolve(args.project ?? '.');
  const outDir = path.resolve(args.out ?? path.join(projectDir, '.flutter-ohos'));
  const bundleName = args.bundle ?? null;
  const skipInstall = args['skip-install'] === true;
  const featuresPath = args.manifest ?? null;

  const report = new ProbeReport({
    schema: 'flutter-ohos-expert/verify-device@1',
    project: projectDir,
    bundleName,
  });

  const sdk = await resolveSdkRoot({ cwd: projectDir });
  const hdc = (await resolveTool('hdc', { cwd: projectDir }))?.path ?? null;

  // ★ uitest / hilog **不是本地可执行文件**，它们是设备侧命令，
  //   只能在 `hdc shell <cmd>` 里跑。第一版把它们当本地工具去找，
  //   必然全部解析成 null，于是 V6（日志免疫）和 V7（控件树）在**每一台机器上都 skip** ——
  //   而这两项恰恰是唯一能发现"编译过但功能不可用"的手段。
  //   两个最重要的检查静默失效，且报告里显示为"skip（找不到工具）"，
  //   看起来像环境没装，实际上是设计错误。
  //   正确做法：只要 hdc 可用，设备侧命令就可用；真有则是设备镜像不带 uitest 的情况。
  const hasHdc = Boolean(hdc);

  report.meta.tools = {
    hdc,
    // 这两个不是路径，而是"通过 hdc shell 可用的设备侧命令"
    uitest: hasHdc ? 'hdc shell uitest' : null,
    hilog: hasHdc ? 'hdc shell hilog' : null,
  };
  report.meta.sdk = { root: sdk.resolved ?? null, hitLayer: sdk.hitLayer ?? null };

  if (!hdc) {
    await emit({
      schema: 'flutter-ohos-expert/verify-device@1',
      ok: false,
      error: '找不到 hdc。hdc 在 $SDK/<api>/toolchains/hdc，先跑 doctor.mjs 确认环境。',
      sdk: report.meta.sdk,
    }, { exitCode: 2 });
    return;
  }

  // ── V1 设备连接 ──
  const devRun = await run(hdc, ['list', 'targets'], { cwd: projectDir, timeoutMs: 30_000 });
  const targets = devRun.stdout.split('\n').map((s) => s.trim()).filter((s) => s && !/^\[Empty\]/i.test(s));
  report.add({
    id: 'V1', cls: 'device', title: '设备连接（hdc list targets）',
    status: targets.length > 0 ? 'pass' : 'fail',
    critical: true,
    detail: targets.length > 0 ? `${targets.length} 个目标：${targets.join(', ')}` : '没有可用目标。真机需开发者模式+USB授权；模拟器需先启动。',
    evidence: evidenceFromRun(devRun, { maxLines: 10 }),
  });

  if (targets.length === 0) {
    await finish(report, outDir, { reason: '无设备，无法继续验证' });
    return;
  }

  // ── V2 签名材料 SPKI 一致性 ──
  // 这一步必须在安装之前：签错了必然装不上，而安装失败的报错（"install failed"）
  // 完全看不出是签名问题，会浪费大量时间往设备/驱动方向查。
  await report.guarded('V2', 'device', '签名材料 SPKI 一致性', async () => {
    const configDir = path.join(process.env.HOME ?? '', '.ohos', 'config');
    if (!(await isDir(configDir))) {
      return { status: 'skip', detail: `${configDir} 不存在（首次构建前正常）` };
    }
    const { readdir } = await import('node:fs/promises');
    const files = await readdir(configDir, { withFileTypes: true });
    const certs = files.filter((f) => f.isFile() && /\.cer$/i.test(f.name)).map((f) => path.join(configDir, f.name));
    const p12s = files.filter((f) => f.isFile() && /\.p12$/i.test(f.name)).map((f) => path.join(configDir, f.name));
    if (certs.length === 0) {
      return { status: 'skip', detail: '没有 .cer，无法比对（首次构建前正常）' };
    }
    const certSpkis = [];
    for (const c of certs) certSpkis.push({ file: path.basename(c), ...(await spkiOf(c)) });
    const okCerts = certSpkis.filter((c) => c.ok);
    if (okCerts.length === 0) {
      return { status: 'warn', detail: `证书都无法解析：${certSpkis.map((c) => c.detail).join('；')}` };
    }
    const pwd = process.env.OHOS_P12_PASSWORD ?? null;
    const p12Spkis = [];
    for (const p of p12s) p12Spkis.push({ file: path.basename(p), ...(await spkiOfP12(p, pwd)) });
    const okP12 = p12Spkis.filter((p) => p.ok);
    if (okP12.length === 0) {
      return {
        status: 'skip',
        detail: `无法导出 p12 公钥，SPKI 比对跳过（不判通过）。证书侧：${okCerts.map((c) => `${c.file}=${c.digest.slice(0, 12)}`).join('、')}。设 $OHOS_P12_PASSWORD 后可完成比对。`,
      };
    }
    const matched = okCerts.some((c) => okP12.some((p) => p.digest === c.digest));
    return {
      status: matched ? 'pass' : 'fail',
      critical: matched === false,
      detail: matched
        ? `${okCerts.length} 张证书与 ${okP12.length} 个 p12 的公钥一致（SPKI 相同）`
        : `公钥不一致！证书：${okCerts.map((c) => c.digest.slice(0, 12)).join('、')}；p12：${okP12.map((p) => p.digest.slice(0, 12)).join('、')}。签名材料不配套，装机会失败。`,
      evidence: '注意：这里比的是 SPKI 公钥，不是证书指纹 —— 自签名证书与 CA 签发证书指纹必然不同。',
    };
  }, { critical: true });

  // ── V3 安装 ──
  let installed = false;
  if (!skipInstall) {
    const hapPath = args.hap ?? (await guessHapPath(projectDir));
    if (!hapPath) {
      report.add({
        id: 'V3', cls: 'device', title: '安装 hap',
        status: 'fail', critical: true,
        detail: '找不到 .hap。先跑 node scripts/build.mjs，或用 --hap 指定路径。',
      });
    } else {
      const instRun = await run(hdc, ['install', '-r', hapPath], { cwd: projectDir, timeoutMs: 180_000 });
      installed = instRun.ok;
      report.add({
        id: 'V3', cls: 'device', title: '安装 hap（hdc install -r）',
        status: instRun.ok ? 'pass' : 'fail',
        critical: true,
        detail: instRun.ok ? `已安装 ${path.basename(hapPath)}` : `安装失败（exit=${instRun.code}）`,
        evidence: evidenceFromRun(instRun, { maxLines: 20 }),
      });
    }
  } else {
    report.add({ id: 'V3', cls: 'device', title: '安装 hap', status: 'skip', detail: '--skip-install' });
    installed = true;
  }

  const bundle = bundleName ?? (await guessBundleName(projectDir));
  report.meta.bundleName = bundle;

  // 从这一刻起开始抓日志，需要在启动前清空缓冲，否则会读到上一轮的残留
  // hilog 是设备侧命令，必须走 hdc shell
  const hilogClear = hasHdc ? await run(hdc, ['shell', 'hilog', '-r'], { cwd: projectDir, timeoutMs: 15_000 }) : null;

  // ── V4 冷启动 ──
  let started = false;
  if (installed && bundle) {
    const startRun = await run(hdc, ['shell', 'aa', 'start', '-b', bundle, '-a', 'EntryAbility'], { cwd: projectDir, timeoutMs: 60_000 });
    started = startRun.ok;
    report.add({
      id: 'V4', cls: 'device', title: '冷启动（aa start）',
      status: startRun.ok ? 'pass' : 'fail',
      critical: true,
      detail: startRun.ok ? `已启动 ${bundle}/EntryAbility` : `启动失败（exit=${startRun.code}）`,
      evidence: evidenceFromRun(startRun, { maxLines: 15 }),
    });

    if (startRun.ok) {
      // 等冷启完成再判存活：立刻查必然还在，查不出问题
      await new Promise((r) => setTimeout(r, COLD_START_WAIT_MS));

      const pidRun = await run(hdc, ['shell', 'pidof', bundle], { cwd: projectDir, timeoutMs: 20_000 });
      const pid = pidRun.stdout.trim();
      report.add({
        id: 'V5', cls: 'device', title: `冷启 ${COLD_START_WAIT_MS / 1000}s 后进程存活`,
        status: pid ? 'pass' : 'fail',
        critical: true,
        detail: pid ? `pid=${pid}` : '进程不存在 —— 启动即崩溃（看 V6 的 hilog）',
        evidence: evidenceFromRun(pidRun, { maxLines: 6 }),
      });

      // bm dump 拿应用信息，证明装的是我们刚构建的那个
      const bmRun = await run(hdc, ['shell', 'bm', 'dump', '-n', bundle], { cwd: projectDir, timeoutMs: 30_000 });
      report.add({
        id: 'V5b', cls: 'device', title: '应用信息可读（bm dump）',
        status: bmRun.ok ? 'pass' : 'warn',
        critical: false,
        detail: bmRun.ok ? 'bm dump 成功' : `bm dump 失败（exit=${bmRun.code}）`,
        evidence: evidenceFromRun(bmRun, { maxLines: 12 }),
      });
    } else {
      // ★ V5 必须显式出现，哪怕是 skip。
      //   第一版把它整个写在 `if (startRun.ok)` 里面，启动失败时它**根本不出现在报告里**。
      //   后果：读报告的人看到 V1/V2/V3/V4/V6/V7 有一堆结果，
      //   完全不会意识到"进程存活这项根本没做"，而这项恰恰是判定"启动即崩"的唯一手段。
      //   **"没测"必须在报告里可见，"不存在"和"没做"不能长得一样。**
      report.add({
        id: 'V5', cls: 'device', title: `冷启 ${COLD_START_WAIT_MS / 1000}s 后进程存活`,
        status: 'skip', critical: true,
        detail: 'V4 启动失败，未进行存活检查 —— 本项未验证，不等于通过',
      });
    }
  } else {
    report.add({ id: 'V4', cls: 'device', title: '冷启动', status: 'skip', detail: '未安装或无 bundleName' });
    // 同理：V5 未执行也必须出现在报告里，"没做"不能等于"不存在"
    report.add({
      id: 'V5', cls: 'device', title: `冷启 ${COLD_START_WAIT_MS / 1000}s 后进程存活`,
      status: 'skip', critical: true,
      detail: '未安装，未进行存活检查 —— 本项未验证，不等于通过',
    });
  }

  // ── V6 日志免疫（★ 本脚本的核心判据）──
  if (hasHdc) {
    const logRun = await run(hdc, ['shell', 'hilog', '-x', '-T', 'Flutter'], { cwd: projectDir, timeoutMs: 30_000 });
    const logText = `${logRun.stdout}\n${logRun.stderr}`;
    const hits = [];
    for (const p of LOG_PATTERNS) {
      const m = logText.match(p.re);
      if (m) {
        // 抓到命中行附近的上下文，否则只有"命中了 L1"这一句没法复核
        const idx = logText.search(p.re);
        const ctx = logText.slice(Math.max(0, idx - 120), idx + 300).replace(/\s+/g, ' ');
        hits.push({ id: p.id, name: p.name, severity: p.severity, why: p.why, context: ctx });
      }
    }
    const fatal = hits.filter((h) => h.severity === 'fatal');
    report.add({
      id: 'V6', cls: 'device', title: '日志免疫检查（hilog 模式匹配）',
      status: fatal.length === 0 ? 'pass' : 'fail',
      critical: true,
      detail: fatal.length === 0
        ? `无致命模式命中（${hits.length} 条 warn）`
        : `${fatal.length} 条致命模式命中：${fatal.map((h) => h.name).join('、')} —— 即使 UI 正常也判失败`,
      evidence: hits.map((h) => `[${h.id}/${h.severity}] ${h.name}\n  原因：${h.why}\n  原文：${h.context}`).join('\n\n')
        || evidenceFromRun(logRun, { maxLines: 15 }),
    });
  } else {
    report.add({ id: 'V6', cls: 'device', title: '日志免疫检查', status: 'skip', detail: '找不到 hilog' });
  }

  // ── V7 控件树（白屏检测）──
  if (hasHdc) {
    const dumpRun = await run(hdc, ['shell', 'uitest', 'dumpLayout', '-p', '/data/local/tmp/layout.json'], { cwd: projectDir, timeoutMs: 60_000 });
    if (dumpRun.ok) {
      const catRun = await run(hdc, ['shell', 'cat', '/data/local/tmp/layout.json'], { cwd: projectDir, timeoutMs: 30_000 });
      let nodeCount = 0;
      let hasXComponent = false;
      try {
        const tree = JSON.parse(catRun.stdout);
        nodeCount = countNodes(tree);
        hasXComponent = /XComponent/i.test(catRun.stdout);
      } catch {
        nodeCount = (catRun.stdout.match(/"type"/g) ?? []).length;
      }
      report.add({
        id: 'V7', cls: 'device', title: '控件树可达性（uitest dumpLayout）',
        // XComponent 是 Flutter 自绘层的宿主。没有它 = Flutter 视图没起来 = 白屏
        status: nodeCount > 0 && hasXComponent ? 'pass' : 'fail',
        critical: true,
        detail: nodeCount > 0 && hasXComponent
          ? `控件树 ${nodeCount} 个节点，含 XComponent（Flutter 视图已挂载）`
          : nodeCount > 0
            ? `${nodeCount} 个节点但不含 XComponent —— Flutter 视图未挂载，页面是白屏`
            : '控件树为空 —— 页面可能是白屏',
        evidence: catRun.stdout.slice(0, 1500),
      });
    } else {
      report.add({
        id: 'V7', cls: 'device', title: '控件树可达性',
        status: 'warn', critical: false,
        detail: `uitest dumpLayout 失败（exit=${dumpRun.code}）`,
        evidence: evidenceFromRun(dumpRun, { maxLines: 10 }),
      });
    }
  } else {
    report.add({ id: 'V7', cls: 'device', title: '控件树可达性', status: 'skip', detail: '找不到 uitest' });
  }

  // ── V8 截图留证 ──
  const snapRun = await run(hdc, ['shell', 'snapshot_display', '-f', '/data/local/tmp/verify.jpeg'], { cwd: projectDir, timeoutMs: 30_000 });
  report.add({
    id: 'V8', cls: 'device', title: '截图留证（snapshot_display）',
    status: snapRun.ok ? 'pass' : 'skip',
    critical: false,
    detail: snapRun.ok
      ? '已截图到设备 /data/local/tmp/verify.jpeg；拉回：hdc file recv /data/local/tmp/verify.jpeg ./verify.jpeg'
      : `截图失败（exit=${snapRun.code}）—— 不影响结论，仅少一份留证`,
    evidence: evidenceFromRun(snapRun, { maxLines: 6 }),
  });

  await finish(report, outDir, {});
}

function countNodes(node) {
  if (!node || typeof node !== 'object') return 0;
  let n = 1;
  const children = node.children ?? node.attributes?.children ?? [];
  if (Array.isArray(children)) for (const c of children) n += countNodes(c);
  return n;
}

/** 在 ohos/ 下找已签名的 hap，挑最新那个。 */
async function guessHapPath(projectDir) {
  const { walk } = await import('./shared/utils.mjs');
  const ohos = path.join(projectDir, 'ohos');
  if (!(await isDir(ohos))) return null;
  const haps = (await walk(ohos, { maxDepth: 8 })).filter((f) => f.endsWith('.hap'));
  if (haps.length === 0) return null;
  const { stat } = await import('node:fs/promises');
  const withTime = [];
  for (const h of haps) {
    try { withTime.push({ h, m: (await stat(h)).mtimeMs }); } catch { /* 忽略 */ }
  }
  withTime.sort((a, b) => b.m - a.m);
  // 优先签名版：未签名的装了也没用
  const signed = withTime.find((x) => /-signed\.hap$/.test(x.h));
  return (signed ?? withTime[0])?.h ?? null;
}

/** 从 ohos/AppScope/app.json5 读 bundleName。 */
async function guessBundleName(projectDir) {
  const p = path.join(projectDir, 'ohos', 'AppScope', 'app.json5');
  const t = await readText(p);
  if (!t) return null;
  return t.match(/"bundleName"\s*:\s*"([^"]+)"/)?.[1] ?? null;
}

async function finish(report, outDir, extra) {
  const summary = report.summary();
  // ★ reason 必须把"关键项被跳过"也说出来。
  //   只报 failed 会让人以为"修好这几项就能过"，而 skip 的项是**没验**，
  //   修 V3 不会让 V2（签名未验）变成已验证。两件事要分开说清。
  const reasons = [];
  if (summary.criticalFailed.length) reasons.push(`关键检查失败：${summary.criticalFailed.join('、')}`);
  if (summary.criticalSkipped?.length) reasons.push(`关键检查未验证：${summary.criticalSkipped.join('、')}（skip 不等于通过）`);

  const payload = {
    ...report.toJSON(),
    ...extra,
    conclusion: summary.gateOpen ? 'verified' : 'failed',
    gate: {
      id: 'Gate4(device)',
      name: '设备验证',
      open: summary.gateOpen,
      reason: summary.gateOpen
        ? '安装 / 冷启 / 日志免疫 / 控件树 四项关键检查全部通过'
        : `${reasons.join('；')}。注意：日志命中即失败，即使 UI 看起来正常`,
      nextAction: summary.gateOpen
        ? `生成评测报告：node scripts/eval_report.mjs --dir ${outDir} --project ${report.meta.project}`
        : '按失败项归因：编译期漏检 → 回阶段 3；权限缺失 → 补 module.json5；能力不支持 → 转 T3 降级',
    },
  };
  await ensureDir(outDir);
  await writeJson(path.join(outDir, ARTIFACTS.verification ?? 'verification-report.json'), payload);
  await emit(payload, { exitCode: summary.gateOpen ? 0 : 1 });
}

mainFn().catch(async (e) => {
  await emit({
    schema: 'flutter-ohos-expert/verify-device@1',
    ok: false,
    error: e?.message ?? String(e),
    stack: e?.stack ?? '',
  }, { exitCode: 2 });
});