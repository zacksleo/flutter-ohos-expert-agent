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
 * ★ 关于 SPKI（这条被实测纠正过两次，第二次才是真问题）：
 *   ① 不能用证书指纹比 —— .p12 里是自签名证书，.cer 是 AGC CA 签发的，
 *      签发者不同，指纹不该相等。
 *   ② **只"比 SPKI"还不够**：AGC 的 .cer 是**整条链**（实测 3 张：
 *      Root CA → Developer Relations CA → 叶子），而 `openssl x509 -in file.cer`
 *      **只读第一张（根 CA）**。拿 p12 公钥去和根 CA 公钥比，恒不相等，
 *      在完全合法的配置上误报"签名材料不配套"，把人赶去重签。
 *      必须先拆链、逐张算 SPKI、任意一张匹配即为配套。
 *   见 spkiAllOf() 的注释与 references/verification-protocol.md §2.4。
 *
 * ★ 关于 hilog 免疫检查（这是本脚本存在的主要理由）：
 *   命中即判失败，**即使 UI 看起来完全正常**。
 *   因为 MissingPluginException 之后 Dart 侧往往 catch 掉了，
 *   用户看到的是"按钮没反应"，而不是"报错"。不查日志就等于放过。
 */

import path from 'node:path';
import os from 'node:os';
import { readdir, mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  isCliEntry,
  ARTIFACTS,
  ProbeReport,
  capabilityFields,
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
  resolveOhosPlatformDir,
  run,
  writeJson,
  assertBundleName,
  assertFaultLogName,
} from './shared/utils.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * 定位 OpenSSL。Windows 默认不把它放进 PATH，但 Git for Windows 和
 * DevEco 机器上通常有 `Git\usr\bin\openssl.exe`；不能只探测裸命令
 * `openssl`，否则签名自检会在 Windows 上因“命令不存在”而崩溃。
 */
let OPENSSL_BIN;
async function resolveOpenSslCommand() {
  if (OPENSSL_BIN !== undefined) return OPENSSL_BIN;
  const candidates = [process.platform === 'win32' ? 'openssl.exe' : 'openssl'];
  if (process.platform === 'win32') {
    const git = await run('where.exe', ['git'], { timeoutMs: 5_000 });
    if (git.ok) {
      for (const line of git.stdout.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)) {
        candidates.push(path.join(path.dirname(line), '..', 'usr', 'bin', 'openssl.exe'));
        candidates.push(path.join(path.dirname(line), '..', 'mingw64', 'bin', 'openssl.exe'));
      }
    }
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
      if (base) candidates.push(path.join(base, 'Git', 'usr', 'bin', 'openssl.exe'));
    }
  }
  for (const candidate of [...new Set(candidates)]) {
    const probe = await run(candidate, ['version'], { timeoutMs: 5_000 });
    if (probe.ok) {
      OPENSSL_BIN = candidate;
      return candidate;
    }
  }
  OPENSSL_BIN = null;
  return null;
}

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
  // ★ L5/L7 的模式都收窄过一次，原因都是"宽正则把正常日志判成致命"：
  //   · L5 原写 `/AppFreeze|THREAD_BLOCK|freeze/i`，实测命中 ArkUI 的常规状态行
  //     `ArkUIInvisibleFreeze: 0`（数值 0 = 没有冻结），在完全健康的启动上误报致命，
  //     把整个 Gate4 直接关掉。收窄为"事件名"而非"含 freeze 字样"。
  //   · L7 原写 `|201`，`201` 在 hilog 里随处可见（进程号、错误码片段、uid），
  //     每次启动都报"权限被拒"。收窄为权限拒绝的**完整措辞**。
  { id: 'L5', name: 'AppFreeze', re: /AppFreeze|APP_FREEZE|APPDFREEZE|THREAD_BLOCK/, severity: 'fatal', why: '主线程阻塞超时。ArkTS 侧同步调用过重会触发。' },
  { id: 'L6', name: 'ArkTS ReferenceError', re: /ReferenceError/, severity: 'warn', why: '可能是三方库非致命路径，需人工看上下文。' },
  { id: 'L7', name: '权限被拒', re: /(?:permission denied|PermissionDenied|GRANT_NOT_GRANTED|does not have permission|Permission verification failed)/i, severity: 'warn', why: '权限未授予。功能是否失败取决于是否做了降级。' },
];

/**
 * V6 免疫检查的日志过滤（纯函数，可单测）。
 * 只保留本应用/引擎日志，并剔除结构化 `[E2E]` 用例行——
 * 第六轮实测：负向用例故意触发未知 method，detail 里写
 * "MissingPluginException（未挂起）" 是给人的证据，不是运行时故障。
 * 这些行由 V9 解析四态结果；重复喂给 V6 会把一条 PASS 的负向用例判成致命。
 */
export function filterImmuneLogLines(rawLog, bundleName) {
  const bundle = bundleName?.split('.').join('\\.');
  const packagePattern = bundle ? new RegExp(`(?<![\\w.])${bundle}(?![\\w.])`) : null;
  return String(rawLog ?? '')
    .split('\n')
    .filter((l) => !packagePattern || packagePattern.test(l) || /\/Flutter[A-Za-z0-9_.-]*/.test(l))
    .filter((l) => !l.includes('[E2E]'))
    .join('\n');
}

/**
 * V9 四态一致性（纯函数，可单测）：找出「疑似伪装成 UNSUPPORTED」的用例。
 *
 * 第七轮实测：sensors_plus_ohos 的三个 EventChannel 在模拟器上 listen 后
 * 3s 内既无事件也无 error，用例若抛一个 Dart 本地的 UnsupportedError 就会
 * 被记成 UNSUPPORTED；V9 原本不校验标签，直接把「静默挂起」当能力缺失放行，
 * 而同插件的 magnetometer 确实吐了真实事件 —— 平台并非没有该能力。
 *
 * UNSUPPORTED 只认平台侧显式回传的证据：
 *   ① 结构化 reason= 字段命中约定不支持码；或
 *   ② detail 里出现平台回传的 PlatformException(<不支持码>) / result.error(...)。
 * 仅有 Dart 本地异常、超时描述、空 detail 的一律标为疑似伪装，拉红 V9。
 */
/**
 * DevEco 自带 JBR 的 java 路径（实跑 l1_ollama 撞出）。
 * 纯命令行机器常无独立 JDK，PATH 里的 /usr/bin/java 是无 JRE 的占位 stub，
 * 真正可用的 JRE 是 DevEco 内置的 JBR。
 */
export function jbrJavaPath(devecoRoot, platform = process.platform) {
  if (!devecoRoot) return null;
  if (platform === 'darwin') return path.join(devecoRoot, 'jbr', 'Contents', 'Home', 'bin', 'java');
  if (platform === 'win32') return path.join(devecoRoot, 'jbr', 'bin', 'java.exe');
  return path.join(devecoRoot, 'jbr', 'bin', 'java');
}

/**
 * 解析可用的 java 运行时：JAVA_HOME > DevEco JBR > PATH 兜底。
 * @returns {Promise<{path:string|null, source:string}>}
 */
export async function resolveJavaRuntime({ cwd, devecoRoot } = {}) {
  const exe = process.platform === 'win32' ? 'java.exe' : 'java';
  if (process.env.JAVA_HOME) {
    const j = path.join(process.env.JAVA_HOME, 'bin', exe);
    if (await isFile(j)) return { path: j, source: 'JAVA_HOME' };
  }
  const root = devecoRoot ?? (process.platform === 'darwin'
    ? '/Applications/DevEco-Studio.app/Contents'
    : process.platform === 'win32'
      ? 'C:\\Program Files\\Huawei\\DevEco Studio'
      : path.join(os.homedir(), 'deveco-studio'));
  const jbr = jbrJavaPath(root);
  if (jbr && await isFile(jbr)) return { path: jbr, source: 'deveco-jbr' };
  const t = await resolveTool('java', { cwd });
  return t?.path ? { path: t.path, source: t.source ?? 'PATH' } : { path: null, source: 'not-found' };
}

export function findAmbiguousUnsupported(features) {
  const codeRe = /(NOT_SUPPORTED|NOT_AVAILABLE|UNAVAILABLE|UNSUPPORTED|not[_-]?(available|supported))/i;
  const platformRe = /(PlatformException\s*\([^)]*(NOT_SUPPORTED|NOT_AVAILABLE|UNAVAILABLE)|result\.error\s*\()/i;
  const hangRe = /(超时|timeout|无事件|无回传|静默|SILENT-HANG|HANG|未响应|无错误|内无)/i;
  return (features ?? []).filter((f) => {
    if (f.status !== 'UNSUPPORTED') return false;
    const detail = String(f.detail ?? '');
    const structured = codeRe.test(String(f.reason ?? ''));
    const platformCode = platformRe.test(detail) || (codeRe.test(detail) && !hangRe.test(detail));
    if (structured || platformCode) return false;
    return hangRe.test(detail) || detail.trim().length === 0;
  });
}

/**
 * V9 用例自证一致性（纯函数，可单测）：找出「PASS 但根本没有求值/断言」的用例。
 *
 * 第九轮实测 UL-04：`supportsMode()` 返回 Future<bool>，用例没 await 直接插值进
 * detail，打印出 "Instance of 'Future<bool>'"，V9 看到 PASS 就放行 —— 实际 API
 * 一次都没跑完，什么都没断言。这类「用例自身假成功」比插件缺陷更危险：
 * 覆盖矩阵会显示绿灯，而判据其实失效了。
 *
 * 命中下列任一信号即标可疑（只作用于 PASS；FAIL/UNSUPPORTED 有自己的校验链）：
 *   ① `Instance of '...'` —— Dart 对象没被 toString/await 就插值；
 *   ② `Closure:` / `function(` —— 把函数体当结果；
 *   ③ 「需人工确认」「未断言」「TODO」—— 用例自己承认没下结论。
 * 负向用例 detail 里出现 MissingPluginException 等预期异常文本不在此列（P-23）。
 */
export function findSuspectPassDetails(features) {
  const unevaluated = /Instance of '[^']*'|Closure:|function\s*\(|需人工确认|未断言|\bTODO\b|\bTBD\b/i;
  return (features ?? []).filter((f) => {
    if (f.status !== 'PASS') return false;
    return unevaluated.test(String(f.detail ?? ''));
  });
}

/**
 * 计算签名材料的 SPKI 摘要。
 *
 * 实现选择：不自己写 ASN.1 解析器，而是用系统 openssl —— 它稳定、可用、
 * 且 `-pubkey -outform DER` 这条路径在各种证书格式上都一致。
 * 自己解析 ASN.1 是这里最容易写错的地方（DER 长度编码、嵌套 SEQUENCE），
 * 写错了会得到"两个都不一样的摘要"，然后被误读成"材料不配套"。
 */
/** 读二进制文件（profile p7b 是 DER，不能当 utf8 文本读一遍再写）。 */
async function readBinary(p) {
  try {
    const { readFile } = await import('node:fs/promises');
    return await readFile(p);
  } catch {
    return null;
  }
}

async function spkiOf(certPath) {
  const openssl = await resolveOpenSslCommand();
  if (!openssl) return { ok: false, commandMissing: true, detail: '找不到 openssl，无法计算 SPKI（不把缺失当匹配）' };
  const r = await run(openssl, ['x509', '-in', certPath, '-pubkey', '-noout', '-outform', 'DER'], {
    timeoutMs: 30_000,
    encoding: 'buffer',
  });
  if (!r.ok) {
    return { ok: false, detail: `openssl 读取失败（exit=${r.code}）：${r.stderr.toString('utf8').trim().slice(0, 200)}` };
  }
  // stdout 是 DER 二进制，必须按 Buffer 原样哈希；先转 UTF-8 再转回会在
  // Windows/Git OpenSSL 上损坏高位字节，导致合法证书被判不匹配。
  const { createHash } = await import('node:crypto');
  const der = r.stdout;
  const digest = createHash('sha256').update(der).digest('hex');
  return { ok: true, digest, bytes: der.length, detail: `SPKI sha256=${digest.slice(0, 16)}…（${der.length} 字节 DER）` };
}

/**
 * 取出一个证书文件里**所有**证书的 SPKI。
 *
 * ★ 这是被一次实测推翻后补的，坑很隐蔽：
 *   AGC 下载的 `.cer` 不是单张证书，而是**整条链**（实测 3 张）：
 *     [0] Huawei CBG Root CA G2            ← 根
 *     [1] Huawei CBG Developer Relations CA G2  ← 中间
 *     [2] CN=杭州鸿安…(Developer)          ← 叶子，**这张才是由 p12 那把密钥派生的**
 *   而 `openssl x509 -in file.cer` 只读**第一张**（= 根 CA）。
 *   于是「p12 的公钥」永远拿去和「根 CA 的公钥」比 → 恒不相等 →
 *   在一个完全合法的签名配置上报 `fail: 签名材料不配套，装机会失败`，
 *   把人赶去重新申请签名材料 —— 而真正有问题的是这段比对代码。
 *
 *   更糟的是这个错**看起来像正确**：9 个 `.cer` 算出来的 SPKI 全都一样（都是根 CA 的公钥），
 *   很容易被误读成"同密钥派生所以必然一致"，从而以为判据得到了验证。
 */
async function spkiAllOf(certPath) {
  const { readFile } = await import('node:fs/promises');
  let text = '';
  try {
    text = await readFile(certPath, 'utf8');
  } catch { /* 二进制 DER，下面走单张路径 */ }

  const pems = text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];

  // 单张 PEM 或二进制 DER：沿用单张逻辑
  if (pems.length <= 1) {
    const one = await spkiOf(certPath);
    return { ...one, digests: one.ok ? [{ spki: one.digest, subject: null }] : [], count: one.ok ? 1 : 0 };
  }

  // 多张：逐张拆出算 SPKI，并取 subject 便于报告里指明是哪一张匹配上
  const { tmpdir } = await import('node:os');
  const { writeFile, unlink } = await import('node:fs/promises');
  const digests = [];
  for (let i = 0; i < pems.length; i++) {
    const tmp = path.join(tmpdir(), `.spki-${process.pid}-${i}-${Date.now()}.pem`);
    try {
      await writeFile(tmp, pems[i], 'utf8');
      const one = await spkiOf(tmp);
      if (one.ok) {
        const openssl = await resolveOpenSslCommand();
        const subj = openssl
          ? await run(openssl, ['x509', '-in', tmp, '-noout', '-subject'], { timeoutMs: 15_000 })
          : { ok: false, stdout: '' };
        digests.push({ spki: one.digest, subject: subj.ok ? subj.stdout.trim().replace(/^subject=/, '') : null });
      }
    } finally {
      try { await unlink(tmp); } catch { /* 忽略 */ }
    }
  }
  return {
    ok: digests.length > 0,
    digest: digests[0]?.spki ?? null,
    digests,
    count: pems.length,
    detail: `链内 ${pems.length} 张证书，SPKI=${digests.map((d) => d.spki.slice(0, 8)).join('/')}`,
  };
}

/**
 * 从 p12 导出公钥再算 SPKI。
 * p12 需要密码；没有密码就无法验，这种情况必须**明确报 skip 而不是 pass**。
 */
async function spkiOfP12(p12Path, password) {
  if (!password) {
    return { ok: false, skipped: true, detail: 'p12 需要密码才能导出公钥；未提供 $OHOS_P12_PASSWORD，本项跳过（不判通过）' };
  }
  const openssl = await resolveOpenSslCommand();
  if (!openssl) return { ok: false, commandMissing: true, detail: '找不到 openssl，无法解析 p12（不把缺失当通过）' };
  // ★ 密码走 stdin（-passin fd:0），不出现在 argv，避免同机用户从 ps/proc 读到（CWE-214）；
  //   临时输出目录用 mkdtemp 独占创建、finally 删除，不再写 p12 同目录的固定文件名（CWE-377）。
  let tmpDir = null;
  try {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'spki-'));
    const tmpDer = path.join(tmpDir, 'pub.pem');
    const r = await run(openssl, [
      // -nocerts -nokeys 会输出空文件（实测 size=0）；要导出证书必须用 -clcerts -nokeys。
      'pkcs12', '-in', p12Path, '-clcerts', '-nokeys', '-passin', 'fd:0', '-out', tmpDer,
    ], { timeoutMs: 30_000, stdin: String(password) + '\n' });
    if (!r.ok) {
      return { ok: false, detail: `p12 解析失败（exit=${r.code}）：${r.stderr.trim().slice(0, 200)}` };
    }
    return await spkiOf(tmpDer);
  } finally {
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function mainFn() {
  // ── 自检：证书链 SPKI 判定 ──
  // 这是一条**回归断言**，不是示例：曾经只用 openssl 读第一张证书，
  // 导致合法配置被误判 fail。本断言现场造一个"CA 密钥 ≠ 叶子密钥"的链，
  // 强制要求"逐张比"实现能匹配到叶子、而"只读第一张"实现必须匹配不到。
  if (process.argv.includes('--self-test')) {
    const results = [];
    const push = (name, pass, got, extra = {}) => results.push({ name, pass, got, ...extra });
    const openssl = await resolveOpenSslCommand();
    if (!openssl) {
      push('S0 OpenSSL 不可用时明确 skip，不崩溃也不伪造通过', true,
        '找不到 openssl；签名 SPKI 自检本轮跳过', { skipped: true });
      await emit({
        schema: 'flutter-ohos-expert/verify-device-selftest@1',
        ok: true,
        total: 1,
        pass: 1,
        fail: 0,
        skipped: 1,
        results,
      });
      return;
    }

    const { mkdir, mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const tmp = await mkdtemp(path.join(tmpdir(), 'vself-'));
    try {
      // 1) 开发者密钥 + 自签证书 → p12
      const devKey = path.join(tmp, 'dev.key');
      const devCrt = path.join(tmp, 'dev.crt');
      await run(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', devKey,
        '-out', devCrt, '-days', '1', '-nodes', '-subj', '/CN=DevLeaf'], { timeoutMs: 60_000 });
      const p12 = path.join(tmp, 'dev.p12');
      await run(openssl, ['pkcs12', '-export', '-inkey', devKey, '-in', devCrt,
        '-out', p12, '-passout', 'pass:selfpw'], { timeoutMs: 60_000 });

      // 2) 另一把密钥当 CA，给 devKey 签一张叶子（模拟 AGC 签发链）
      const caKey = path.join(tmp, 'ca.key');
      const caCrt = path.join(tmp, 'ca.crt');
      await run(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', caKey,
        '-out', caCrt, '-days', '1', '-nodes', '-subj', '/CN=RealCA'], { timeoutMs: 60_000 });
      const csr = path.join(tmp, 'dev.csr');
      await run(openssl, ['req', '-new', '-key', devKey, '-out', csr, '-subj', '/CN=DevLeaf'], { timeoutMs: 60_000 });
      const leaf = path.join(tmp, 'leaf.crt');
      await run(openssl, ['x509', '-req', '-in', csr, '-CA', caCrt, '-CAkey', caKey,
        '-CAcreateserial', '-out', leaf, '-days', '1'], { timeoutMs: 60_000 });

      // 3) 拼成链：CA 在前、叶子在后（这正是 AGC 的排布）
      const [caPem, leafPem] = await Promise.all([readText(caCrt), readText(leaf)]);
      const chain = path.join(tmp, 'chain.cer');
      await writeFile(chain, `${caPem}\n${leafPem}\n`, 'utf8');

      // 4) p12 侧公钥
      const p12Crt = path.join(tmp, 'p12.crt');
      const ex = await run(openssl, ['pkcs12', '-in', p12, '-clcerts', '-nokeys',
        '-passin', 'pass:selfpw', '-out', p12Crt], { timeoutMs: 60_000 });
      push('S1 p12 可导出证书', ex.ok, ex.ok ? 'ok' : ex.stderr.slice(0, 80));
      const p12Spki = (await spkiOf(p12Crt)).digest;

      // 4b) p12 密码走 stdin（-passin fd:0）：正确密码能导出，错误密码必须失败
      const viaStdin = await spkiOfP12(p12, 'selfpw');
      const wrongPw = await spkiOfP12(p12, 'definitely-wrong');
      push('S1b p12 密码经 stdin 导出公钥；错误密码必须失败（负向）',
        viaStdin.ok === true && viaStdin.digest === p12Spki && wrongPw.ok === false,
        `ok=${viaStdin.ok} digestMatch=${viaStdin.digest === p12Spki} wrongOk=${wrongPw.ok}`);

      // 5) 关键断言：逐张比能命中叶子
      const all = await spkiAllOf(chain);
      push('S2 链被识别为多张（应 = 2）', all.count === 2, `count=${all.count}`);
      push('S3 逐张比能找到与 p12 匹配的叶子',
        all.digests.some((d) => d.spki === p12Spki),
        `matched=${all.digests.some((d) => d.spki === p12Spki)}`);

      // 6) 反证：只读第一张（CA）必然匹配不到 —— 这条证明缺陷真实存在
      const firstOnly = (await spkiOf(chain)).digest;
      push('S4【反证】只读第一张(CA)必然不匹配 p12',
        firstOnly !== p12Spki,
        `first=${firstOnly.slice(0, 8)} p12=${p12Spki.slice(0, 8)}`);

      // 7) 单张证书仍走通旧路径
      const single = await spkiAllOf(leaf);
      push('S5 单张证书也能正确解析', single.ok && single.count === 1, `count=${single.count}`);

      // 8) V6 免疫日志：结构化 [E2E] 行必须剔除（第六轮负向用例误报的回归）
      const sample = [
        'A00000/com.example.demo_app/ [E2E] PK-04 PASS 1ms :: plugin=x api=y | MissingPluginException（未挂起）',
        'A00000/com.example.demo_app/ flutter: MissingPluginException: No implementation found for method foo',
        'A00000/com.other.app/ flutter: MissingPluginException: 别的包',
      ].join('\n');
      const filtered = filterImmuneLogLines(sample, 'com.example.demo_app');
      push('S6 免疫日志剔除 [E2E] 结构化用例行（负向用例预期异常不得误报）',
        !filtered.includes('[E2E]') && !filtered.includes('未挂起'), filtered);
      push('S7 非 E2E 行的真实异常仍保留，且按 bundleName 排除其它应用',
        filtered.includes('No implementation found') && !filtered.includes('别的包'), filtered);

      // 9) V9 四态一致性：第七轮实测的伪 UNSUPPORTED 必须被识别
      const fake = {
        plugin: 'sensors_plus_ohos', api: 'accelerometerEventStream',
        status: 'UNSUPPORTED', reason: '',
        detail: 'UnsupportedError: accelerometer: 模拟器 3s 内无事件且无错误回传（平台不具备该传感器）',
      };
      push('S8 超时/静默型 UNSUPPORTED 无平台错误码 → 必须判疑似伪装',
        findAmbiguousUnsupported([fake]).length === 1,
        JSON.stringify(findAmbiguousUnsupported([fake]).map((f) => f.api)));
      const legit = [
        { ...fake, api: 'withReason', reason: 'NOT_SUPPORTED', detail: '平台显式声明不支持' },
        { ...fake, api: 'withCode', detail: 'PlatformException(NOT_AVAILABLE): sensor missing' },
        { ...fake, api: 'legacyExplicit', detail: '显式声明：ohos 无 getLibraryPath' },
        { ...fake, api: 'passed', status: 'PASS', detail: 'ok' },
      ];
      push('S9 有 reason 码/平台错误码/显式声明的 UNSUPPORTED 不误报，PASS 不参与',
        findAmbiguousUnsupported(legit).length === 0,
        JSON.stringify(findAmbiguousUnsupported(legit).map((f) => f.api)));

      // 10) V9 用例自证：第九轮 UL-04 的 Future 未 await 假成功必须被识别
      const fakePass = [
        { plugin: 'url_launcher_harmonyos', api: 'supportsMode', status: 'PASS',
          detail: "platformDefault=Instance of 'Future<bool>' inAppWebView=Instance of 'Future<bool>'" },
        { plugin: 'x', api: 'needHuman', status: 'PASS', detail: '返回 true（需人工确认）' },
      ];
      push('S10 PASS 行的未求值对象/待人工确认 detail → 必须判用例假成功',
        findSuspectPassDetails(fakePass).length === 2,
        JSON.stringify(findSuspectPassDetails(fakePass).map((f) => f.api)));
      const realPass = [
        { plugin: 'x', api: 'awaited', status: 'PASS', detail: 'platformDefault=true inAppWebView=false（均已 await）' },
        { plugin: 'x', api: 'negative', status: 'PASS', detail: 'MissingPluginException（显式拒绝，未挂起）' },
        { plugin: 'x', api: 'failed', status: 'FAIL', detail: "Instance of 'Future<bool>'" },
        { plugin: 'x', api: 'unsup', status: 'UNSUPPORTED', detail: '需人工确认' },
      ];
      push('S11 已求值 PASS / 负向用例预期异常文本 / 非 PASS 状态都不误报',
        findSuspectPassDetails(realPass).length === 0,
        JSON.stringify(findSuspectPassDetails(realPass).map((f) => f.api)));

      // 12) JBR java 路径：三平台各自正确，空根返回 null（不猜）
      const mac = jbrJavaPath('/Applications/DevEco-Studio.app/Contents', 'darwin');
      const win = jbrJavaPath('C:\\Program Files\\Huawei\\DevEco Studio', 'win32');
      const lin = jbrJavaPath('/home/u/deveco-studio', 'linux');
      const none = jbrJavaPath(null, 'darwin');
      push('S12 JBR java 路径三平台正确，空根返回 null',
        mac.endsWith(path.join('jbr', 'Contents', 'Home', 'bin', 'java'))
        && win.endsWith(path.join('jbr', 'bin', 'java.exe'))
        && lin.endsWith(path.join('jbr', 'bin', 'java'))
        && none === null,
        JSON.stringify({ mac, win, lin, none }));

      // 13) 外部探针纯函数：构造一棵内联控件树，覆盖定位/断言/日志的正向与负向
      const sampleTree = {
        attributes: { type: 'View', text: '', bounds: '[0,0][1280,2832]' },
        children: [
          { attributes: { type: 'Button', text: '', bounds: '[14,150][182,318]' } },
          { attributes: { type: 'Header', text: '<模型选择>', bounds: '[196,137][1098,332]' } },
          { attributes: { type: 'Button', text: '', bounds: '[1112,150][1280,318]' } },
          { attributes: { type: 'Text', text: '设置', bounds: '[0,584][1064,780]' } },
          { attributes: { type: 'TextInput', text: '', bounds: '[112,2692][1168,2776]' } },
        ],
      };
      const pb = parseBounds('[14,150][182,318]');
      push('S13 parseBounds 正确取中心，非法输入返回 null',
        pb.cx === 98 && pb.cy === 234 && parseBounds('garbage') === null,
        JSON.stringify(pb));

      const flat = flattenNodes(sampleTree);
      push('S14 flattenNodes 递归拍平（应含根共 6 个）', flat.length === 6, `n=${flat.length}`);

      push('S15 regionOf 按象限判定左上/右上',
        regionOf('[14,150][182,318]', 1280, 2832) === 'topLeft'
        && regionOf('[1112,150][1280,318]', 1280, 2832) === 'topRight',
        'region ok');
      // 负向：窗口不在原点时，绝对坐标不能直接当宽高用
      //   实测 Sidekick 窗口 [740,523][2140,1398]，导航中心 (796,717)：
      //   不传原点会算成 bottomLeft，传原点才是 topLeft。
      push('S15b 窗口有原点偏移时象限按窗口内相对位置判定（负向：忽略原点即红）',
        regionOf('[740,679][853,756]', 1400, 875, 740, 523) === 'topLeft'
        && regionOf('[740,679][853,756]', 2140, 1398) === 'bottomLeft',
        JSON.stringify({
          withOrigin: regionOf('[740,679][853,756]', 1400, 875, 740, 523),
          withoutOrigin: regionOf('[740,679][853,756]', 2140, 1398),
        }));

      const byText = locateNode(flat, { text: '设置' }, 1280, 2832);
      const byRegion = locateNode(flat, { type: 'Button', position: 'topLeft' }, 1280, 2832);
      const missing = locateNode(flat, { text: '不存在的节点' }, 1280, 2832);
      const byCoords = locateNode(flat, { coords: [100, 200] }, 1280, 2832);
      push('S16 locateNode 支持文本/类型+区域/坐标，找不到返回 null（负向）',
        byText?.attributes?.text === '设置'
        && byRegion?.attributes?.bounds === '[14,150][182,318]'
        && missing === null && Array.isArray(byCoords._coords),
        JSON.stringify({ byText: !!byText, byRegion: !!byRegion, missing, byCoords: byCoords._coords }));

      const twoInputs = {
        attributes: { type: 'root', bounds: '[0,0][100,100]' },
        children: [
          { attributes: { type: 'TextInput', text: '13800138000', bounds: '[0,0][100,10]' } },
          { attributes: { type: 'TextInput', text: '', bounds: '[0,10][100,20]' } },
        ],
      };
      const firstDefault = locateNode(flattenNodes(twoInputs), { type: 'TextInput' }, 100, 100);
      const secondInput = locateNode(flattenNodes(twoInputs), { type: 'TextInput', nth: 1 }, 100, 100);
      const outOfRange = locateNode(flattenNodes(twoInputs), { type: 'TextInput', nth: 5 }, 100, 100);
      push('S16b locateNode 支持 nth 选中第 n 个同类节点；越界返回 null（负向）',
        firstDefault?.attributes?.text === '13800138000'
        && secondInput?.attributes?.bounds === '[0,10][100,20]'
        && outOfRange === null,
        JSON.stringify({ first: firstDefault?.attributes?.text ?? null,
          second: secondInput?.attributes?.bounds ?? null, outOfRange }));

      const goodExpect = evalExpectation(sampleTree, { textExists: ['设置'], typeExists: 'XComponent' }, 1280, 2832);
      const badExpect = evalExpectation(sampleTree, { textExists: ['主机地址'], nodeCountMin: 100 }, 1280, 2832);
      push('S17 evalExpectation 满足时通过，缺文本/节点不足时失败（负向）',
        goodExpect.pass === false && goodExpect.detail.includes('XComponent')
        && badExpect.pass === false && badExpect.detail.includes('主机地址') && badExpect.detail.includes('100'),
        JSON.stringify({ good: goodExpect.detail, bad: badExpect.detail }));

      const fatalLog = 'A000FF/com.demo/Flutter: MissingPluginException: No implementation for getFoo';
      const cleanLog = 'A000FF/com.demo/Flutter: normal render ok';
      push('S18 scanFatalHits 致命命中返回清单，干净日志返回 null',
        Array.isArray(scanFatalHits(fatalLog, 'com.demo')) && scanFatalHits(cleanLog, 'com.demo') === null,
        JSON.stringify(scanFatalHits(fatalLog, 'com.demo')?.map((h) => h.name)));

      // 19) classifyScreen 四类屏幕识别
      const mkTree = (texts) => ({
        attributes: { type: 'View', text: '', bounds: '[0,0][1280,2832]' },
        children: texts.map((t) => ({ attributes: { type: 'Text', text: t, bounds: '[0,0][10,10]' } })),
      });
      push('S19 classifyScreen 正确区分 home/drawer/settings/subpage',
        classifyScreen(mkTree(['<模型选择>'])) === 'home'
        && classifyScreen(mkTree(['导航菜单', '设置'])) === 'drawer'
        && classifyScreen(mkTree(['主机地址', '行为'])) === 'settings'
        && classifyScreen(mkTree(['GitHub', '开源许可证'])) === 'subpage',
        'classify ok');
      // 负向：主界面 SnackBar 含"主机地址"但无分区入口，必须判 home 而非 settings
      push('S20 主界面 SnackBar 文案不得误判为 settings',
        classifyScreen(mkTree(['<模型选择>', '没有填写主机地址，请打开设置以进行设置'])) === 'home',
        'snackbar guard');

      // 22) 自定义 home 标记：不同 App 的主界面文案不能被写死在工具里
      push('S22 自定义 home 标记（textExists）命中判 home，未命中仍 subpage',
        classifyScreen(mkTree(['OK', 'counter=3']), { textExists: ['OK'] }) === 'home'
        && classifyScreen(mkTree(['OK', 'counter=3']), { textExists: ['NOPE'] }) === 'subpage',
        'custom home marker');

      // 23) 无 home 标记时未知页不得盲按 Back；drawer/settings 仍要按
      push('S23 无 home 标记时未知页不按 Back，drawer/settings 仍按 Back',
        shouldPressBack('subpage', false) === false
        && shouldPressBack('drawer', false) === true
        && shouldPressBack('settings', false) === true
        && shouldPressBack('home', false) === false,
        'back policy');

      // 21) hapSignToolCandidates：hdc 反推优先、多候选去重
      {
        const hdcPath = '/x/sdk/default/openharmony/toolchains/hdc';
        const cands = hapSignToolCandidates(hdcPath, '/x/sdk');
        const expectedFromHdc = path.join(path.dirname(hdcPath), 'lib', 'hap-sign-tool.jar');
        const unique = new Set(cands).size === cands.length;
        push('S21 hapSignToolCandidates 首项为 hdc 同级 lib 且整体去重',
          cands[0] === expectedFromHdc && cands.length >= 2 && unique,
          JSON.stringify(cands));
      }

      // 24) P-169 桌面多窗口：必须裁到被测应用，匹配不到时不许回退整棵树
      {
        const desktop = {
          attributes: { type: 'root', hostWindowId: '' },
          children: [
            { attributes: { type: 'root', bundleName: 'com.huawei.hmos.settings', hostWindowId: '233' },
              children: [
                { attributes: { type: 'Text', text: '设置', hostWindowId: '233' } },
                { attributes: { type: 'Text', text: '应用和元服务', hostWindowId: '233' } },
              ] },
            { attributes: { type: 'root', bundleName: 'com.demo.app', hostWindowId: '405' },
              children: [
                { attributes: { type: 'XComponent', hostWindowId: '405' } },
                { attributes: { type: 'Text', text: 'Ollama', hostWindowId: '405' } },
              ] },
          ],
        };
        const hit = scopeTreeToBundle(desktop, 'com.demo.app');
        const miss = scopeTreeToBundle(desktop, 'com.not.installed');
        const noName = scopeTreeToBundle(desktop, null);
        push('S24 scopeTreeToBundle 只返回被测窗口；找不到/无 bundleName 必须 matched=false 且 tree=null（不得回退整棵树）',
          hit.matched === true && countNodes(hit.tree) === 3
          && !/设置/.test(JSON.stringify(hit.tree))
          && miss.matched === false && miss.tree === null
          && noName.matched === false && noName.tree === null,
          JSON.stringify({ hitNodes: hit.matched ? countNodes(hit.tree) : null, miss: miss.reason }));
      }

      // 25) 窗口清单要给得出"谁在桌面上、各占多少节点"
      {
        const desktop = {
          attributes: { type: 'root' },
          children: [
            { attributes: { hostWindowId: '233', bundleName: 'com.huawei.hmos.settings' },
              children: [{ attributes: { hostWindowId: '233' } }, { attributes: { hostWindowId: '233' } }] },
            { attributes: { hostWindowId: '405', bundleName: 'com.demo.app' } },
          ],
        };
        const inv = windowInventory(desktop);
        const settings = inv.find((w) => w.hostWindowId === '233');
        push('S25 windowInventory 按 hostWindowId 统计节点数与 bundleName，且按节点数降序',
          settings?.nodes === 3 && settings.bundles[0] === 'com.huawei.hmos.settings'
          && inv[0].hostWindowId === '233'
          && inv.every((w, i) => i === 0 || inv[i - 1].nodes >= w.nodes),
          JSON.stringify(inv));
      }

      // 26) 语义文本为 0 时，文本清单必须被识破（否则会拿空选择器去判 15/15 全红）
      {
        const appWindow = {
          attributes: { type: 'root', bundleName: 'com.demo.app' },
          children: [{ attributes: { type: 'XComponent' } }, { attributes: { type: 'Text', text: 'Ollama' } }],
        };
        const onlyCoords = { features: [{ steps: [{ action: 'click', locator: { coords: [10, 10] } }] }] };
        const byText = { features: [{ steps: [{ action: 'click', locator: { text: '设置' } }] }] };
        const byExpect = { features: [{ steps: [{ action: 'assert', expect: { textExists: ['模型选择'] } }] }] };
        const flutterWin = {
          attributes: { type: 'root', bundleName: 'com.demo.app' },
          children: [
            { attributes: { type: 'DecorBar' }, children: [{ attributes: { type: 'Text', text: 'Ollama' } }] },
            { attributes: { type: 'XComponent' }, children: [{ attributes: { type: 'View' } }] },
          ],
        };
        push('S26b flutterContentTextCount 只数 XComponent 内的文本：窗口标题不算语义可用',
          flutterContentTextCount(flutterWin) === 0,
          String(flutterContentTextCount(flutterWin)));
        push('S26 semanticTextCount 与 manifestUsesText：文本清单才受语义树缺失影响，坐标清单不受',
          semanticTextCount(appWindow) === 1
          && manifestUsesText(onlyCoords) === false
          && manifestUsesText(byText) === true && manifestUsesText(byExpect) === true,
          JSON.stringify({ texts: semanticTextCount(appWindow), coords: manifestUsesText(onlyCoords),
            byText: manifestUsesText(byText) }));
      }

      // 27) V2c 签名替代：只在 V2b skip 且 signed+installed 同时成立时放行（负向齐全）
      {
        const on = v2cVerdict({ v2bStatus: 'skip', installed: true });
        const off = v2cVerdict({ v2bStatus: 'pass', installed: true });
        const bad = v2cVerdict({ v2bStatus: 'fail', installed: true });
        {
          const strict = v10Priority({});
          const deferred = v10Priority({ deferFeatures: true });
          const mk = (critical) => {
            const rep = new ProbeReport({ schema: 'flutter-ohos-expert/verify-device@1' });
            rep.add({ id: 'V3', status: 'pass', critical: true });
            rep.add({ id: 'V10', status: 'skip', critical });
            return rep.summary();
          };
          push('S28 V10 默认 critical 且全 SKIP 关门；--defer-features 才降级并交由 e2e-probe（负向）',
            strict.critical === true && strict.deferred === null
            && deferred.critical === false && deferred.deferred === 'e2e-probe'
            && mk(strict.critical).gateOpen === false
            && mk(deferred.critical).gateOpen === true,
            JSON.stringify({ strict, deferred, strictGate: mk(strict.critical).gateOpen, deferredGate: mk(deferred.critical).gateOpen }));
        }
        push('S27 V2c：V2b skip + signed>0 + 安装成功才 pass；V2b pass/fail 不启用；未签名/未安装 skip（负向）',
          on.applicable === true && on.decide(1).status === 'pass'
          && on.decide(0).status === 'skip'
          && v2cVerdict({ v2bStatus: 'skip', installed: false }).decide(1).status === 'skip'
          && off.applicable === false && bad.applicable === false,
          JSON.stringify({ on: on.decide(1).status, noSigned: on.decide(0).status,
            notInstalled: v2cVerdict({ v2bStatus: 'skip', installed: false }).decide(1).status,
            v2bPass: off.applicable, v2bFail: bad.applicable }));
      }
      // 29) 首启阻断页：文案仍在 = 未解除，不得继续断言（负向：把阻断页当首页）
      {
        const blocked = mkTree(['Ignore', 'Dashboard', 'Projects', 'Explore']);
        const cleared = mkTree(['Dashboard', 'Projects', 'Explore']);
        push('S29 blockerStillVisible 只按 dismissButtons 判定：仍可见返回标签，消失/未声明返回 null（负向）',
          blockerStillVisible(blocked, ['Ignore']) === 'Ignore'
          && blockerStillVisible(cleared, ['Ignore']) === null
          && blockerStillVisible(cleared, []) === null
          && blockerStillVisible(cleared, null) === null,
          JSON.stringify({
            blocked: blockerStillVisible(blocked, ['Ignore']),
            cleared: blockerStillVisible(cleared, ['Ignore']),
            none: blockerStillVisible(cleared, null),
          }));
      }
      // 30) 外部探针置顶命令：有 bundle 才发，字段顺序固定（负向：空 bundle 不得发命令）
      {
        const ok = JSON.stringify(raiseAbilityArgv('com.demo.app'))
          === JSON.stringify(['shell', 'aa', 'start', '-a', 'EntryAbility', '-b', 'com.demo.app']);
        const custom = JSON.stringify(raiseAbilityArgv('com.demo.app', 'MainAbility'))
          === JSON.stringify(['shell', 'aa', 'start', '-a', 'MainAbility', '-b', 'com.demo.app']);
        push('S30 探针置顶命令按 bundle 生成，空 bundle 返回 null（负向）',
          ok && custom && raiseAbilityArgv('') === null && raiseAbilityArgv(null) === null,
          JSON.stringify({ ok, custom, empty: raiseAbilityArgv('') }));
      }

      // 31) clearAppData 声明式清理：只认严格 true + 有 bundle（负向：字符串/未声明/无 bundle 都不得清）
      {
        const on = shouldClearAppData({ clearAppData: true }, 'com.demo.app');
        const offKeep = shouldClearAppData({}, 'com.demo.app');
        const offStr = shouldClearAppData({ clearAppData: 'yes' }, 'com.demo.app');
        const offNum = shouldClearAppData({ clearAppData: 1 }, 'com.demo.app');
        const offNoBundle = shouldClearAppData({ clearAppData: true }, null);
        const argv = clearAppDataArgv('com.demo.app');
        push('S31 clearAppData：仅严格 true 且有 bundle 才清理，命令为 bm clean -n <bundle> -d（负向齐全）',
          on === true && offKeep === false && offStr === false && offNum === false && offNoBundle === false
          && JSON.stringify(argv) === JSON.stringify(['shell', 'bm', 'clean', '-n', 'com.demo.app', '-d'])
          && clearAppDataArgv('') === null && clearAppDataArgv(null) === null,
          JSON.stringify({ on, offKeep, offStr, offNum, offNoBundle, argv }));
      }
      // 32) 置顶生效判定：被压成条带必须判 occluded，正常比例/只有自己一个窗口不得误判（负向）
      {
        const mkWin = (id, bundle, height) => ({
          attributes: { hostWindowId: id, bundleName: bundle, bounds: `[0,0][1000,${height}]` },
          children: [{ attributes: { hostWindowId: id, bounds: `[10,10][990,${height - 10}]` } }],
        });
        const desktop = { attributes: { hostWindowId: '', bounds: '[0,0][2880,1920]' } };
        const strip = {
          attributes: { type: 'root' },
          children: [desktop, mkWin('585', 'com.demo.app', 59), mkWin('203', 'com.tencent.workbuddy', 1622)],
        };
        const normal = {
          attributes: { type: 'root' },
          children: [desktop, mkWin('585', 'com.demo.app', 1286), mkWin('203', 'com.tencent.workbuddy', 1622)],
        };
        const alone = { attributes: { type: 'root' }, children: [desktop, mkWin('585', 'com.demo.app', 900)] };
        const missing = { attributes: { type: 'root' }, children: [desktop, mkWin('203', 'com.tencent.workbuddy', 1622)] };
        const vStrip = occlusionVerdict(strip, 'com.demo.app');
        const vNormal = occlusionVerdict(normal, 'com.demo.app');
        const vAlone = occlusionVerdict(alone, 'com.demo.app');
        const vMissing = occlusionVerdict(missing, 'com.demo.app');
        const vNoBundle = occlusionVerdict(normal, '');
        push('S32 occlusionVerdict：条带(59/1622)判遮挡、正常(1286/1622)放行、单窗口不误判、缺窗口判遮挡（负向）',
          vStrip.occluded === true && vStrip.appHeight === 59
          && vNormal.occluded === false && vAlone.occluded === false
          && vMissing.occluded === true && vNoBundle.occluded === false,
          JSON.stringify({ strip: vStrip, normal: vNormal, alone: vAlone, missing: vMissing, noBundle: vNoBundle }));
      }

      // 33) V7 置顶重抓条件：未命中/遮挡才重试，可见树与末轮不重试（负向齐全）
      {
        const visible = { matched: true, tree: {} };
        const occluded = { matched: true, tree: {} };
        const rows = {
          visible: shouldRetryLayoutForForeground({ scoped: visible, verdict: { occluded: false }, attempt: 1 }),
          occluded: shouldRetryLayoutForForeground({ scoped: occluded, verdict: { occluded: true }, attempt: 1 }),
          second: shouldRetryLayoutForForeground({ scoped: occluded, verdict: { occluded: true }, attempt: 2 }),
          unmatched: shouldRetryLayoutForForeground({ scoped: { matched: false }, verdict: { occluded: false }, attempt: 1 }),
          unparsed: shouldRetryLayoutForForeground({ scoped: null, verdict: null, attempt: 1 }),
          last: shouldRetryLayoutForForeground({ scoped: occluded, verdict: { occluded: true }, attempt: 3 }),
          over: shouldRetryLayoutForForeground({ scoped: occluded, verdict: { occluded: true }, attempt: 4 }),
        };
        push('S33 V7 置顶重抓：可见树不重试、条带/未命中重试、第 3 轮必停（负向）',
          rows.visible === false && rows.occluded === true && rows.second === true
          && rows.unmatched === true && rows.unparsed === true
          && rows.last === false && rows.over === false,
          JSON.stringify(rows));
      }

      // 34) bundleName 发现必须覆盖 module 工程的 .ohos 根（L4 真机实测 V7 落空的根因）
      {
        const proj = path.join(tmp, 'l4-proj');
        await mkdir(path.join(proj, '.ohos', 'AppScope'), { recursive: true });
        await writeFile(path.join(proj, '.ohos', 'AppScope', 'app.json5'),
          '{ "app": { "bundleName": "ohos.expert.l4_hybrid_module" } }\n');
        const modOnly = await guessBundleName(proj);
        await mkdir(path.join(proj, 'ohos', 'AppScope'), { recursive: true });
        await writeFile(path.join(proj, 'ohos', 'AppScope', 'app.json5'),
          '{ "app": { "bundleName": "com.app.hap" } }\n');
        const both = await guessBundleName(proj);
        const empty = await guessBundleName(path.join(tmp, 'no-such-project'));
        push('S34 guessBundleName 认 .ohos（module 工程）、ohos/ 优先、缺文件返回 null（负向）',
          modOnly === 'ohos.expert.l4_hybrid_module' && both === 'com.app.hap' && empty === null,
          JSON.stringify({ modOnly, both, empty }));
      }

      // 36) bundleName / faultlog 文件名白名单：设备侧命令注入必须拒绝（CWE-78/CWE-22）
      {
        const proj = path.join(tmp, 'evil-bundle');
        await mkdir(path.join(proj, 'ohos', 'AppScope'), { recursive: true });
        await writeFile(path.join(proj, 'ohos', 'AppScope', 'app.json5'),
          '{ "app": { "bundleName": "x$(id)" } }\n');
        let guessRejected = false;
        try { await guessBundleName(proj); } catch { guessRejected = true; }

        const badLogs = ['../../etc/passwd', 'a/b', 'x;id', '..', '.'];
        let logRejected = 0;
        for (const n of badLogs) { try { assertFaultLogName(n); } catch { logRejected += 1; } }
        const goodLog = assertFaultLogName('cppcrash-com.demo.app-20261204.log');
        push('S36 bundleName 与 faultlog 文件名白名单：注入串/路径穿越必须拒绝（负向）',
          guessRejected && logRejected === badLogs.length
          && goodLog === 'cppcrash-com.demo.app-20261204.log'
          && assertBundleName('com.demo.app_1') === 'com.demo.app_1',
          JSON.stringify({ guessRejected, logRejected, goodLog }));
      }

      // 35) P-242：pubspec 声明为 module 时，即使残留 ohos/ 也必须优先 .ohos/
      //     负向：旧实现按 ohos/ 优先，会读到误生成空壳的 bundleName。
      {
        const proj = path.join(tmp, 'l4-prio');
        await mkdir(path.join(proj, '.ohos', 'AppScope'), { recursive: true });
        await mkdir(path.join(proj, 'ohos', 'AppScope'), { recursive: true });
        await writeFile(path.join(proj, 'pubspec.yaml'),
          'name: l4_prio\nflutter:\n  module:\n    ohosBundleName: ohos.expert.l4_prio\n');
        await writeFile(path.join(proj, '.ohos', 'AppScope', 'app.json5'),
          '{ "app": { "bundleName": "ohos.expert.l4_prio" } }\n');
        await writeFile(path.join(proj, 'ohos', 'AppScope', 'app.json5'),
          '{ "app": { "bundleName": "com.wrong.stale" } }\n');
        const moduleWins = await guessBundleName(proj);
        // 反向对照：去掉 module 声明后应回落到 ohos/（证明优先级由工程形态决定）
        await writeFile(path.join(proj, 'pubspec.yaml'), 'name: l4_prio\n');
        const appWins = await guessBundleName(proj);
        push('S35 module 工程 .ohos 优先于残留 ohos/，普通工程仍 ohos/ 优先（负向）',
          moduleWins === 'ohos.expert.l4_prio' && appWins === 'com.wrong.stale',
          JSON.stringify({ moduleWins, appWins }));
      }

    } finally {
      try { await rm(tmp, { recursive: true, force: true }); } catch { /* 忽略 */ }
    }

    // S37 ★ Flutter 原生 tag 过滤回归：FlutterJNI/FlutterEngine/FlutterActivity
    //      后面没有单词边界，旧正则会把不含包名的致命行整条丢掉。
    {
      const raw = [
        'E A0C0F00/FlutterJNI: MissingPluginException: No implementation for getFoo',
        'E A0C0F00/FlutterEngine: native crash',
        'E A0C0F00/FlutterActivity: activity failure',
      ].join('\n');
      const kept = filterImmuneLogLines(raw, 'com.example.app');
      const hits = scanFatalHits(raw, 'com.example.app') ?? [];
      push('S37 FlutterJNI/FlutterEngine/FlutterActivity 标签不被包名过滤器丢弃，MissingPluginException 必须命中（负向）',
        kept.includes('/FlutterJNI') && kept.includes('/FlutterEngine') && kept.includes('/FlutterActivity')
        && hits.some((h) => h.id === 'L1'),
        JSON.stringify({ kept: kept.split('\n'), hits: hits.map((h) => h.id) }));
    }

    // S38 ★ 空白控件树上的负向断言必须 BLOCKED，不能恒真 PASS；
    //      非控件树无关的空 expect 仍可按"无待判条件"通过。
    {
      const empty = { attributes: { type: 'root', bounds: '[0,0][100,100]' }, children: [] };
      const noText = evalExpectation(empty, { textNotExists: ['Error'] }, 100, 100);
      const noType = evalExpectation(empty, { typeNotExists: 'XComponent' }, 100, 100);
      const neutral = evalExpectation(empty, {}, 100, 100);
      push('S38 空控件树的 textNotExists/typeNotExists 返回 pass=false / blocked=true（BLOCKED），非控件断言不误伤（负向）',
        noText.pass === false && noText.blocked === true && noText.detail.includes('控件树为空')
        && noType.pass === false && noType.blocked === true
        && neutral.pass === true,
        JSON.stringify({ noText, noType, neutral }));
    }

    const pass = results.filter((r) => r.pass).length;
    await emit({
      schema: 'flutter-ohos-expert/verify-device-selftest@1',
      ok: pass === results.length,
      assertions: results.length,
      pass,
      failures: results.filter((r) => !r.pass),
      results,
    }, { exitCode: pass === results.length ? 0 : 1 });
    return;
  }

  const args = parseArgs();
  const projectDir = path.resolve(args.project ?? '.');
  const outDir = path.resolve(args.out ?? path.join(projectDir, '.flutter-ohos'));
  // --bundle 来自命令行 / 外部脚本，进入设备侧 shell 前先过包名白名单（CWE-78）。
  const bundleName = args.bundle ? assertBundleName(String(args.bundle), '--bundle') : null;
  const skipInstall = args['skip-install'] === true;
  const featuresPath = args.manifest ? path.resolve(args.manifest) : null;
  const deferFeatures = args['defer-features'] === true;
  // 功能清单不只驱动 V10，也决定 V3b 的前置动作（clearAppData），
  // 所以要在安装之后、冷启动之前就解析一次；V10 复用同一份，不重复读盘。
  const manifestEarly = featuresPath && await isFile(featuresPath)
    ? (await readJson(featuresPath))?.value ?? null
    : null;
  const manifestPolicy = manifestEarly && /feature-manifest@/.test(String(manifestEarly.schema ?? ''))
    ? manifestEarly : null;

  const report = new ProbeReport({
    schema: 'flutter-ohos-expert/verify-device@1',
    project: projectDir,
    bundleName,
  });

  const sdk = await resolveSdkRoot({ cwd: projectDir });
  // ★ 必须把探到的 SDK 根传给 resolveTool（P-168）。
  //   只给 cwd 时 resolveTool 会退回 ~/deveco-studio/sdk，于是"SDK 明明在
  //   $TOOL_HOME/sdk、hdc 就在 $TOOL_HOME/sdk/default/openharmony/toolchains 下"
  //   也会被判定成"找不到 hdc"，设备验证整段跳过 —— 这是把环境探针的结果丢掉不用。
  const hdc = (await resolveTool('hdc', {
    cwd: projectDir,
    sdkRoot: sdk.resolved ?? undefined,
  }))?.path ?? null;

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
    const configDir = path.join(os.homedir(), '.ohos', 'config');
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
    for (const c of certs) certSpkis.push({ file: path.basename(c), ...(await spkiAllOf(c)) });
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
        detail: `无法导出 p12 公钥，SPKI 比对跳过（不判通过）。证书侧：${okCerts.map((c) => `${c.file}=${c.digests.map((d) => d.spki.slice(0, 8)).join('/')}`).join('、')}。设 $OHOS_P12_PASSWORD 后可完成比对。`,
      };
    }
    // ★ 必须对**证书链里的每一张**都比，不能只比第一张。
    //   `.cer` 是链（实测 3 张：Root CA → Developer Relations CA → 叶子），
    //   `openssl x509 -in file` 只读第一张（根 CA），拿它跟 p12 公钥比必然不等。
    const allCertDigests = okCerts.flatMap((c) => c.digests.map((d) => ({ ...d, file: c.file, chainLen: c.count })));
    const hits = [];
    for (const c of allCertDigests) {
      for (const p of okP12) {
        if (c.spki === p.digest) hits.push({ cert: c.file, subject: c.subject, chainLen: c.chainLen, p12: p.file });
      }
    }
    const matched = hits.length > 0;
    return {
      status: matched ? 'pass' : 'fail',
      critical: matched === false,
      detail: matched
        ? `p12 与证书链中的实体证书公钥一致（SPKI 相同）：${hits.map((h) => `${h.cert} 链内第 ${h.subject ? h.subject.slice(0, 40) : '?'} 张 ↔ ${h.p12}`).join('；')}`
        : `公钥不一致！已比对 ${allCertDigests.length} 张链内证书：${allCertDigests.map((c) => `${c.file}[${c.spki.slice(0, 8)}]`).join('、')}；p12：${okP12.map((p) => `${p.file}[${p.digest.slice(0, 8)}]`).join('、')}。签名材料不配套，装机会失败。`,
      evidence: [
        '这里比的是 SPKI 公钥，不是证书指纹 —— 自签名证书与 CA 签发证书的指纹不应相等。',
        `证书侧共 ${okCerts.length} 个 .cer，链内合计 ${allCertDigests.length} 张证书（AGC 的 .cer 是整条链，不是单张）。`,
        ...allCertDigests.map((c) => `  ${c.file}（链长 ${c.chainLen}）SPKI=${c.spki.slice(0, 16)}… subject=${c.subject ?? '(未取到)'}`),
        ...okP12.map((p) => `  ${p.file} SPKI=${p.digest.slice(0, 16)}…`),
      ].join('\n'),
    };
  }, { critical: true });

  // ── V2b 签名产物自洽（verify-app + profile bundleName 对齐）──
  //
  // 为什么单列一项，而不是并进 V2：
  //   V2 比的是"本机 ~/.ohos/config 里的材料互不配套"，需要 p12 口令，常常 skip。
  //   而**真正会让人踩坑的是另一种**：材料本身自洽、签名也成功了，
  //   但 profile 绑定的 bundleName 与工程不一致 —— 装不上或装上起不来。
  //   这是实测事故：为了复用旧材料把 bundleName 改成 com.example.auto_sign，
  //   后来又改回来，构建缓存残留旧包名 → 装机后 native abort：
  //     [LoadJSPandaFile] load hsp failed, hsp name:com.example.auto_sign/entry
  //   而 --skip-install 场景下连装都没装，只有提前比 bundleName 才能拦住。
  //
  // verify-app 不需要任何口令，所以这一项**永远能跑**，不该是 skip。
  await report.guarded('V2b', 'device', '签名产物自洽（verify-app + profile bundleName）', async () => {
    // args.hap 可能是相对进程 cwd 的路径，而子进程 cwd 是 projectDir，必须 resolve 成绝对路径
    const hapPath = args.hap ? path.resolve(args.hap) : (await guessHapPath(projectDir));
    if (!hapPath) return { status: 'skip', detail: '找不到 .hap，未验证签名产物（不等于通过）' };

    const sdkResolved = (await resolveSdkRoot({ cwd: projectDir })).resolved ?? null;
    const signTool = await locateHapSignTool(hdc, sdkResolved);
    if (!signTool) {
      return { status: 'skip', detail: '在 hdc 同级 lib、SDK default 与版本目录下均找不到 hap-sign-tool.jar，无法验证签名产物' };
    }
    const javaRes = await resolveJavaRuntime({ cwd: projectDir });
    if (!javaRes.path) {
      return { status: 'fail', critical: true, detail: '找不到可用的 java 运行时（JAVA_HOME/DevEco JBR/PATH 均无），无法 verify-app' };
    }
    const java = javaRes.path;
    const outDir = path.join(projectDir, '.flutter-ohos');
    const chainOut = path.join(outDir, '.verify-chain.cer');
    const profOut = path.join(outDir, '.verify-profile.p7b');
    await ensureDir(outDir);
    const vr = await run(java, [
      '-jar', signTool, 'verify-app',
      '-inFile', hapPath, '-outCertChain', chainOut, '-outProfile', profOut,
    ], { cwd: projectDir, timeoutMs: 120_000 });

    const evidence = [`java 运行时：${javaRes.source} → ${java}`, evidenceFromRun(vr, { maxLines: 12 })];
    if (!vr.ok) {
      return {
        status: 'fail', critical: true,
        detail: `verify-app 失败（exit=${vr.code}）—— hap 签名无效或结构被破坏`,
        evidence: evidence.join('\n'),
      };
    }

    // 从导出的 profile 里读 bundle-name。p7b 是 PKCS#7 包裹的 JSON，
    // 不解析 ASN.1 也能用正则取字段（实测可行，且不引入额外依赖）。
    const profBuf = await readBinary(profOut);
    const profText = profBuf ? profBuf.toString('utf8') : '';
    const profBundle = profText.match(/"bundle-name"\s*:\s*"([^"]+)"/)?.[1] ?? null;
    const profType = profText.match(/"type"\s*:\s*"([^"]+)"/)?.[1] ?? null;
    const projectBundle = bundleName ?? (await guessBundleName(projectDir));

    if (!profBundle) {
      return {
        status: 'warn', critical: true,
        detail: 'verify-app 通过，但未能从导出的 profile 中解析出 bundle-name（格式可能变化）',
        evidence: evidence.join('\n'),
      };
    }
    evidence.push(`profile.type=${profType ?? '?'}  profile.bundle-name=${profBundle}  工程 bundleName=${projectBundle}`);

    const same = profBundle === projectBundle;
    return {
      status: same ? 'pass' : 'fail',
      // ★ 必须恒为 critical：这一项是 V2 的免口令替代品，它过了才能豁免 V2 的 skip。
      //   写成 `critical: !same` 会导致通过时降级成非关键项，gate 就不会认这次替代。
      critical: true,
      substitutes: ['V2'],
      detail: same
        ? `verify-app 通过；profile 绑定 bundleName 与工程一致（${profBundle}，type=${profType ?? '?'}）`
        : `profile 绑定的 bundleName=${profBundle}，而工程是 ${projectBundle} —— 签出来的 hap 装不上，或装上后加载 HSP 失败（native abort）。必须重新生成与工程同名的签名材料，或把工程 bundleName 对齐。`,
      evidence: evidence.join('\n'),
    };
  }, { critical: true, substitutes: ['V2'] });

  // ── V3 安装 ──
  let installed = false;
  if (!skipInstall) {
    // args.hap 可能是相对进程 cwd 的路径，而子进程 cwd 是 projectDir，必须 resolve 成绝对路径
    const hapPath = args.hap ? path.resolve(args.hap) : (await guessHapPath(projectDir));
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

  // ── V2c：签名证据替代（V2/V2b 的第三条路）──
  //
  // 实测：HarmonyOS PC 上既导不出 p12 公钥（V2 skip），也找不到 hap-sign-tool.jar（V2b skip），
  // 但构建产物 build.json 已标记 signed=true，且 hdc install 成功 —— 签名显然是有效的。
  // 这两项 skip 属于"本机缺验签工具"，不是"签名有问题"，不能因此把设备闸门关上，
  // 否则真正该暴露的阻断（V10 功能探针不可用）会被签名工具噪音掩盖。
  // 仍然透明：V2c 作为独立检查出现，并声明 substitutes，报告里会写 V2←V2c、V2b←V2c。
  const v2bCheck = report.checks.find((c) => c.id === 'V2b');
  const v2c = v2cVerdict({ v2bStatus: v2bCheck?.status ?? null, installed });
  if (v2c.applicable) {
    const signedFacts = await readSignedHapEvidence(projectDir);
    const decided = v2c.decide(signedFacts.signed.length);
    report.add({
      id: 'V2c', cls: 'device', title: '签名证据替代（构建产物 signed + 安装成功）',
      status: decided.status,
      critical: true,
      substitutes: ['V2', 'V2b'],
      detail: decided.detail,
      evidence: signedFacts.evidence,
    });
  }

  const bundle = bundleName ?? (await guessBundleName(projectDir));
  report.meta.bundleName = bundle;

  // ── V3b 应用数据清理（可选前置条件）──
  // 只由功能清单显式声明触发：冷启动类断言（首启引导页、未登录态）要可重复执行，
  // 而 `hdc install -r` 保留 data 目录。未声明时**不动**用户数据，也不出现在报告里
  // 假装"已清理"；声明了但命令失败则红 —— 前置条件没做到，后面的断言结论不可信。
  if (installed && bundle && manifestPolicy) {
    report.meta.appData = manifestPolicy.clearAppData === true
      ? 'clearAppData=true（bm clean -d）'
      : '保留设备上已有应用数据（清单未声明 clearAppData）';
    if (shouldClearAppData(manifestPolicy, bundle)) {
      await run(hdc, ['shell', 'aa', 'force-stop', bundle], { cwd: projectDir, timeoutMs: 20_000 });
      const clrRun = await run(hdc, clearAppDataArgv(bundle), { cwd: projectDir, timeoutMs: 60_000 });
      report.add({
        id: 'V3b', cls: 'device', title: '清空应用数据（manifest.clearAppData=true）',
        status: clrRun.ok ? 'pass' : 'fail',
        critical: true,
        detail: clrRun.ok
          ? `已清空 ${bundle} 的 data 目录，冷启动断言可重复执行`
          : `bm clean -d 失败（exit=${clrRun.code}）—— 首启类断言会在残留数据上运行，结论不可信`,
        evidence: evidenceFromRun(clrRun, { maxLines: 10 }),
      });
    }
  }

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
        detail: pid
          ? `pid=${pid}`
          : `进程不存在 —— 启动即崩溃。${await readCrashReason(hdc, bundle, projectDir)}`,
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
    // ★ 不能 `hilog -x -T Flutter`。
    //
    //   实测（API 26 模拟器，Flutter 3.35.8-ohos）Dart 侧 `print` 落到的 tag 是
    //   `XComFlutterOHOS_Native`，前缀是 `A00000/<bundleName>/`；只有引擎自身的
    //   日志才走 `A000FF/<bundleName>/Flutter`。按 `-T Flutter` 过滤会漏掉**全部**
    //   Dart 侧异常痕迹 —— 而 MissingPluginException / TypeError 恰恰都出现在那里。
    //   这是"免疫检查全绿但功能全挂"的典型假阳性来源。
    //
    //   所以改为全量抓取后按 bundleName 过滤：既能覆盖引擎日志，也能覆盖 Dart print。
    const logRun = await run(hdc, ['shell', 'hilog', '-x'], { cwd: projectDir, timeoutMs: 60_000 });
    const rawLog = `${logRun.stdout}\n${logRun.stderr}`;
    // P-242：bundleName 必须走共享发现逻辑，module 工程的 app.json5 在 `.ohos/`。
    const bundleName = await guessBundleName(projectDir);
    const logText = filterImmuneLogLines(rawLog, bundleName);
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
    // ★ 自愈置顶（P-225）：桌面随时可能弹出别的程序（RustDesk / ToDesk / WorkBuddy /
    //   AI 助手）把被测窗口压成条带。此时 dumpLayout 只返回可见的一小段，白屏判定
    //   拿到的是残缺树。先抓一次；窗口没命中或被判遮挡就 `aa start` 置顶后重抓，
    //   最多 3 轮。只重试「量具没在最前面」这一种状态，XComponent 缺失仍按白屏判红。
    const raiseTrail = [];
    let dumpRun = null;
    let catRun = null;
    let rawTree = null;
    let scoped = null;
    let verdict = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      dumpRun = await run(hdc, ['shell', 'uitest', 'dumpLayout', '-p', '/data/local/tmp/layout.json'], { cwd: projectDir, timeoutMs: 60_000 });
      catRun = null;
      rawTree = null;
      scoped = null;
      verdict = null;
      if (!dumpRun.ok) {
        raiseTrail.push(`attempt ${attempt}: dumpLayout 失败 exit=${dumpRun.code}`);
        break;
      }
      catRun = await run(hdc, ['shell', 'cat', '/data/local/tmp/layout.json'], { cwd: projectDir, timeoutMs: 30_000 });
      try { rawTree = JSON.parse(catRun.stdout); } catch { rawTree = null; }
      if (rawTree) {
        scoped = scopeTreeToBundle(rawTree, report.meta.bundleName);
        verdict = occlusionVerdict(rawTree, report.meta.bundleName);
        raiseTrail.push(`attempt ${attempt}: matched=${scoped.matched} ${verdict.occluded ? 'occluded' : 'visible'}（${verdict.reason}）`);
      } else {
        raiseTrail.push(`attempt ${attempt}: dumpLayout 返回不可解析`);
      }
      if (!shouldRetryLayoutForForeground({ scoped, verdict, attempt })) break;
      const raiseArgv = raiseAbilityArgv(report.meta.bundleName);
      if (!raiseArgv) break;
      const raiseRun = await run(hdc, raiseArgv, { cwd: projectDir, timeoutMs: 30_000 });
      raiseTrail.push(`attempt ${attempt}: aa start rc=${raiseRun.code}`);
      await sleep(1200);
    }
    if (dumpRun?.ok) {
      // ★ 必须先把整棵桌面树收敛到被测应用的窗口（P-169）。
      //   HarmonyOS PC 的 dumpLayout 会把桌面上**所有窗口**都吐出来（实测 5 个：
      //   系统设置 292 节点、任务栏 220、通知中心 94、提醒弹窗 34、被测应用 31）。
      //   不裁剪时 "nodeCount > 0" 永远成立 —— 应用白屏也能因为桌面上别家窗口的节点而"通过"。
      const matched = Boolean(scoped?.matched);
      const nodeCount = matched ? countNodes(scoped.tree) : 0;
      const hasXComponent = matched ? /XComponent/i.test(JSON.stringify(scoped.tree)) : false;
      const inventory = rawTree ? windowInventory(rawTree) : [];
      report.meta.treeScope = {
        matched,
        reason: scoped?.reason ?? '无控件树',
        windows: inventory,
        raiseTrail,
      };
      const invText = inventory.length
        ? `窗口清单：${inventory.map((wd) => `win=${wd.hostWindowId || '-'}(${wd.bundles.join(',') || '?'},${wd.nodes}节点)`).join('；')}`
        : '';
      const retryText = raiseTrail.length > 1 ? `；置顶轨迹：${raiseTrail.join('；')}` : '';
      const occludedText = verdict?.occluded ? `；置顶重试后仍被遮挡：${verdict.reason}` : '';
      report.add({
        id: 'V7', cls: 'device', title: '控件树可达性（uitest dumpLayout）',
        // XComponent 是 Flutter 自绘层的宿主。没有它 = Flutter 视图没起来 = 白屏
        status: matched && nodeCount > 0 && hasXComponent ? 'pass' : 'fail',
        critical: true,
        detail: matched
          ? (nodeCount > 0 && hasXComponent
            ? `被测窗口 ${nodeCount} 个节点，含 XComponent（Flutter 视图已挂载）${occludedText}${retryText}`
            : `${nodeCount} 个节点但不含 XComponent —— Flutter 视图未挂载，页面是白屏${occludedText}${retryText}`)
          : `控件树里找不到被测应用 ${report.meta.bundleName ?? '(未知 bundleName)'} 的窗口`
            + `（${scoped?.reason ?? '无控件树'}）—— 桌面其它窗口的节点不能拿来充数。${invText}${retryText}`,
        evidence: (matched ? JSON.stringify(scoped.tree) : (catRun?.stdout ?? '')).slice(0, 1500)
          + (invText ? `\n${invText}` : '')
          + (raiseTrail.length ? `\n置顶轨迹：${raiseTrail.join('；')}` : ''),
      });
    } else {
      report.add({
        id: 'V7', cls: 'device', title: '控件树可达性',
        status: 'warn', critical: false,
        detail: `uitest dumpLayout 失败（exit=${dumpRun?.code}）`,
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

  // ── V9 用例级结果（[E2E] 协议 → features.json + api-coverage.json）──
  //
  // ★ 为什么这一项必须存在：
  //   eval_report 的「功能完备度」读 features.json，而**全项目没有任何脚本产出它**，
  //   于是那个指标永远是 "无法计算"，Gate 5 永远过不了。
  //   这里把它接上：App 打印
  //     `[E2E] <id> <PASS|FAIL|UNSUPPORTED|SKIP> <ms>ms :: plugin=… api=… reason=… | <detail>`
  //
  // ★ 为什么是四态而不是三态：
  //   UNSUPPORTED = 能力确实没有，且插件/桥接**显式**表达了不支持（UnsupportedError /
  //   约定错误码 / 类型化的 NotAvailable 异常）。它与 FAIL 的区别是"缺陷 vs 环境"，
  //   与 SKIP 的区别是"查过且确认没有 vs 压根没查"。
  //   三者混用会把桥接写错藏进"设备不支持"里 —— 那正是最不该被掩盖的一类问题。
  //
  // ★ 为什么 PASS 之外的用例也要进产物：
  //   只写通过项等于自证，完备度恒为 100%。FAIL / UNSUPPORTED / SKIP 全部留在清单里，
  //   由 eval_report 决定各自计入哪个分母。
  if (hasHdc) {
    // ★ 必须自己重跑一遍并**累积**抓取，不能单次抓现有缓冲区。
    //   hilog -x 是环形缓冲区，单次抓取会被系统日志挤出窗口：
    //   实测把 App 跑完、静置 30s 后再单抓，[E2E] 行数为 0；
    //   而每 2.5s 抓一次并累积，34 条全部拿到。
    //   元凶是 openAppSettings 会拉起系统设置页，随后数百行 AppPermissionViewModel
    //   日志把 [E2E] 行挤出缓冲区 —— 这正是"日志看起来空 = 以为没输出"的陷阱。
    if (bundle) {
      try {
        await run(hdc, ['shell', 'aa', 'force-stop', bundle], { timeoutMs: 20_000 });
        await run(hdc, ['shell', 'hilog', '-r'], { timeoutMs: 20_000 });
        await run(hdc, ['shell', 'aa', 'start', '-a', 'EntryAbility', '-b', bundle], { timeoutMs: 20_000 });
      } catch { /* 重跑失败则退回"抓现有缓冲"策略，至少不阻断 */ }
    }
    const chunks = [];
    for (let i = 0; i < 12; i += 1) {
      const r = await run(hdc, ['shell', 'hilog', '-x'], { cwd: projectDir, timeoutMs: 60_000 });
      chunks.push(`${r.stdout}\n${r.stderr}`);
      if (i < 11) await new Promise((res) => setTimeout(res, 2500));
    }
    const e2eText = chunks.join('\n');
    const re = /\[E2E\]\s+(\S+)\s+(PASS|FAIL|UNSUPPORTED|SKIP)\s+(\d+)ms\s*::\s*(.*)/g;
    // detail 段的元信息：plugin=… api=… [reason=…] | 人话
    const metaRe = /plugin=(\S+)\s+api=(\S+)(?:\s+reason=(\S+))?\s*\|\s*(.*)/;
    const seen = new Map(); // id → 最早出现的那条（同一行会被重复打印多次）
    let m;
    while ((m = re.exec(e2eText)) !== null) {
      const id = m[1].trim();
      // 这两行是 App 的元信息，不是用例：
      //   summary                      —— 自汇总，算进去会让分母凭空 +1 且恒为 PASS
      //   coverage.not_supported_codes —— 码表自报，用于一致性校验
      if (id === 'summary' || id === 'coverage.not_supported_codes') continue;
      if (seen.has(id)) continue;
      const rest = (m[4] ?? '').trim();
      const mm = metaRe.exec(rest);
      seen.set(id, {
        name: id,
        status: m[2],
        ms: Number(m[3]),
        plugin: mm ? mm[1] : '-',
        api: mm ? mm[2] : '-',
        reason: mm && mm[3] ? mm[3] : '',
        detail: mm ? mm[4].trim() : rest,
      });
    }
    const features = [...seen.values()];
    if (features.length === 0) {
      report.add({
        id: 'V9', cls: 'device', title: '用例级结果（[E2E] 协议）',
        status: 'skip', critical: false,
        detail: 'hilog 中没有 [E2E] 行 —— 应用未按协议打印用例结果，功能完备度无法计算',
      });
    } else {
      const cnt = (s) => features.filter((f) => f.status === s).length;
      const pass = cnt('PASS');
      const fail = cnt('FAIL');
      const unsupported = cnt('UNSUPPORTED');
      const skip = cnt('SKIP');
      // 四态一致性：UNSUPPORTED 必须自带平台侧显式证据，否则是拿"设备不支持"掩盖缺陷。
      const ambiguous = findAmbiguousUnsupported(features);
      const ambiguousLabels = ambiguous.map((f) => `${f.plugin}.${f.api}`);
      // 第九轮：PASS 也可能没有真正验证过 API。用例把 Future 直接插进 detail
      // 就是「绿灯但没测」，必须和伪 UNSUPPORTED 一样拉红。
      const suspect = findSuspectPassDetails(features);
      const suspectLabels = suspect.map((f) => `${f.plugin}.${f.api}`);
      const payload = {
        schema: 'flutter-ohos-expert/features@2',
        generatedAt: new Date().toISOString(),
        source: 'hilog [E2E] 协议（App 自报，非本脚本推断）',
        // total = **有明确结论**的用例数（PASS + FAIL + UNSUPPORTED）。
        // SKIP 单列：它表示"没查/查不了"，既不算通过也不该被当成失败。
        total: pass + fail + unsupported,
        passed: pass,
        failed: fail,
        unsupported,
        skipped: skip,
        // 疑似伪装 UNSUPPORTED：标签是 UNSUPPORTED，但既没有 reason= 约定错误码，
        // 也没有平台回传的错误码，detail 反而是超时/静默描述。计入产物供 eval_report 消费。
        ambiguousUnsupported: ambiguousLabels,
        // 疑似「用例自身假成功」：PASS 但 detail 是未求值对象 / 明确待人工确认。
        suspectPass: suspectLabels,
        features,
      };
      await ensureDir(outDir);
      await writeJson(path.join(outDir, 'features.json'), payload);

      // ── API 覆盖矩阵：按 (plugin, api) 聚合 ──
      //   为什么不能只报"用例数"：一个插件 9 个 API 只测 2 个时，
      //   "2 条用例全绿"和"功能完备"是两件事。分母必须是 API 面。
      const byPkg = new Map();
      for (const f of features) {
        const key = f.plugin || '-';
        if (!byPkg.has(key)) byPkg.set(key, []);
        byPkg.get(key).push(f);
      }
      const plugins = [...byPkg.entries()].map(([plugin, list]) => {
        const c = (s) => list.filter((x) => x.status === s).length;
        return {
          plugin,
          apis: list.length,
          pass: c('PASS'),
          fail: c('FAIL'),
          unsupported: c('UNSUPPORTED'),
          skip: c('SKIP'),
          unsupportedApis: list.filter((x) => x.status === 'UNSUPPORTED')
            .map((x) => ({ api: x.api, reason: x.reason, detail: x.detail })),
          failedApis: list.filter((x) => x.status === 'FAIL')
            .map((x) => ({ api: x.api, detail: x.detail })),
        };
      }).sort((a, b) => a.plugin.localeCompare(b.plugin));

      const concluded = pass + fail + unsupported;
      const coverage = {
        schema: 'flutter-ohos-expert/api-coverage@1',
        generatedAt: new Date().toISOString(),
        source: 'hilog [E2E] 协议；每项 API 一条，按 (plugin, api) 去重',
        totals: {
          apis: features.length,
          concluded,
          pass,
          fail,
          unsupported,
          skip,
          // 有结论率：跑了并给出了明确判断的比例
          coverageRatio: features.length ? Number((concluded / features.length).toFixed(4)) : null,
          // 通过率：在"可判定"的项里通过的比例。UNSUPPORTED 不计入分母 ——
          // 硬件本就没有的能力不该拉低通过率，但它在上一行 coverageRatio 里是被如实统计的。
          passRate: (pass + fail) ? Number((pass / (pass + fail)).toFixed(4)) : null,
        },
        plugins,
        unsupported: features.filter((f) => f.status === 'UNSUPPORTED')
          .map((f) => ({ plugin: f.plugin, api: f.api, reason: f.reason, detail: f.detail })),
        failures: features.filter((f) => f.status === 'FAIL')
          .map((f) => ({ plugin: f.plugin, api: f.api, detail: f.detail })),
      };
      await writeJson(path.join(outDir, 'api-coverage.json'), coverage);

      report.add({
        id: 'V9', cls: 'device', title: '用例级结果（[E2E] 协议）',
        // 有 FAIL 就是失败：用例是功能是否可用的直接证据，比控件树更接近用户视角。
        // UNSUPPORTED 不拉红：那是能力缺失，且已被显式声明 —— 但必须逐条列出，不许沉默。
        // 有 FAIL 就是失败；UNSUPPORTED 缺平台证据同样拉红 —— 否则静默挂起可以伪装成环境限制。
        // PASS 但 detail 未求值同样拉红 —— 否则用例自己就能制造假绿灯（第九轮 P-33）。
        status: (fail === 0 && ambiguous.length === 0 && suspect.length === 0) ? 'pass' : 'fail',
        critical: true,
        detail: `${features.length} 个 API：PASS ${pass} / FAIL ${fail} / UNSUPPORTED ${unsupported} / SKIP ${skip}`
          + (fail ? `；失败：${features.filter((f) => f.status === 'FAIL').map((f) => `${f.plugin}.${f.api}`).join('、')}` : '')
          + (unsupported ? `；不支持：${features.filter((f) => f.status === 'UNSUPPORTED').map((f) => `${f.plugin}.${f.api}(${f.reason || '?'})`).join('、')}` : '')
          + (ambiguous.length ? `；疑似伪装 UNSUPPORTED（无平台显式证据）：${ambiguousLabels.join('、')}` : '')
          + (suspect.length ? `；疑似用例假成功（PASS 但 detail 未求值）：${suspectLabels.join('、')}` : ''),
        evidence: features.map((f) => `${f.plugin}.${f.api} ${f.status}`
          + `${f.reason ? `[${f.reason}]` : ''} ${f.ms}ms :: ${f.detail}`).join('\n'),
      });
    }
  } else {
    report.add({ id: 'V9', cls: 'device', title: '用例级结果（[E2E] 协议）', status: 'skip', detail: '找不到 hdc' });
  }

  // ── V10 外部探针驱动（不依赖应用 [E2E]，读 feature-manifest 用 uitest 逐项验证）──
  if (hasHdc && manifestPolicy) {
    const manifest = manifestPolicy;
    {
      const probeFeatures = await runExternalProbe(hdc, manifest, projectDir, bundle);
      const cnt = (s) => probeFeatures.filter((f) => f.status === s).length;
      const passed = cnt('PASS');
      const failed = cnt('FAIL');
      const unsupported = cnt('UNSUPPORTED');
      const skipped = cnt('SKIP');
      const payload = {
        schema: 'flutter-ohos-expert/features@2',
        generatedAt: new Date().toISOString(),
        source: '外部探针（uitest 控件树 + 坐标注入；非应用 [E2E] 自报）',
        total: passed + failed + unsupported,
        passed,
        failed,
        unsupported,
        skipped,
        dismissTrail: probeFeatures.dismissTrail ?? [],
        features: probeFeatures,
      };
      await ensureDir(outDir);
      await writeJson(path.join(outDir, 'features.json'), payload);

      const v10 = v10Priority({ deferFeatures });
      report.add({
        id: 'V10', cls: 'device', title: '外部探针功能验证（feature-manifest）',
        // ★ failed===0 不等于通过（P-170）：全部 SKIP 时没有任何功能点被执行过，
        //   判 pass 就是"没测=满分"。只有真跑出 PASS 且无 FAIL 才算 pass。
        status: failed > 0 ? 'fail' : (passed > 0 ? 'pass' : 'skip'),
        // --defer-features：本项全 SKIP 不关门，但必须由后续 e2e 阶段接管；
        // 没声明该标志时仍 critical=true，全 SKIP 必须红。
        critical: v10.critical,
        detail: `${probeFeatures.length} 个功能点：PASS ${passed} / FAIL ${failed}`
          + (unsupported ? ` / UNSUPPORTED ${unsupported}` : '')
          + (skipped ? ` / SKIP ${skipped}` : '')
          + (failed ? `；失败：${probeFeatures.filter((f) => f.status === 'FAIL').map((f) => f.id).join('、')}` : '')
          + (v10.deferred ? `；已交由 ${v10.deferred} 复核` : ''),
        evidence: [
          ...(probeFeatures.dismissTrail ?? []).map((t) => `阻断页处置：${t}`),
          ...probeFeatures.map((f) => `${f.id} ${f.status}${f.logClean ? '' : ' [日志不干净]'} ${f.ms}ms :: ${f.detail}`),
        ].join('\n'),
      });
    }
  }

  await finish(report, outDir, {});
}

function countNodes(node) {
  if (!node || typeof node !== 'object') return 0;
  let n = 1;
  const children = node.children ?? node.attributes?.children ?? [];
  if (Array.isArray(children)) for (const c of children) n += countNodes(c);
  return n;
}

/**
 * 把 dumpLayout 的全桌面树收敛到被测应用的窗口子树（P-169）。
 *
 * HarmonyOS PC（多窗口桌面）实测：`uitest dumpLayout` 输出的是**整个桌面**的窗口栈，
 * 一次 dump 里有 5 个窗口、672 个节点，其中被测应用只占 31 个。不收敛的后果不是
 * "少测一点"，而是三种错判同时发生：
 *   ① V7 的 "节点数 > 0" 恒真 —— 白屏也能因为别家应用的窗口节点而通过；
 *   ② 文本断言命中别家应用（实测「设置」命中的是 com.huawei.hmos.settings）；
 *   ③ 按整棵树算出来的坐标点击会落到前景窗口，改到系统设置/弹窗的状态。
 * 因此匹配不到时必须返回 matched=false 由调用方判失败，**不许**回退成整棵树。
 */
export function scopeTreeToBundle(tree, bundleName) {
  if (!tree || typeof tree !== 'object') return { tree: null, matched: false, reason: '控件树为空' };
  if (!bundleName) return { tree: null, matched: false, reason: '没有 bundleName，无法归属窗口' };
  const target = String(bundleName);
  let hit = null;
  const walk = (n) => {
    if (!n || hit) return;
    if (String(n?.attributes?.bundleName ?? '') === target) { hit = n; return; }
    for (const c of n.children ?? []) walk(c);
  };
  walk(tree);
  if (!hit) return { tree: null, matched: false, reason: `控件树里没有 bundleName=${target} 的窗口` };
  return { tree: hit, matched: true, reason: 'ok' };
}

/** 每个窗口的 bundleName 与节点数 —— 匹配不到时的可复核证据。 */
export function windowInventory(tree) {
  const m = new Map();
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    const a = n.attributes ?? {};
    const w = String(a.hostWindowId ?? '');
    const e = m.get(w) ?? { hostWindowId: w, bundles: new Set(), nodes: 0 };
    e.nodes += 1;
    if (a.bundleName) e.bundles.add(String(a.bundleName));
    m.set(w, e);
    for (const c of n.children ?? []) walk(c);
  };
  walk(tree);
  return [...m.values()]
    .map((e) => ({ hostWindowId: e.hostWindowId, bundles: [...e.bundles], nodes: e.nodes }))
    .sort((a, b) => b.nodes - a.nodes);
}

/** 子树里非空 text 的节点数。0 = Flutter 语义树没进控件树，文本选择器必然全空。 */
export function semanticTextCount(tree) {
  let n = 0;
  const walk = (x) => {
    if (!x || typeof x !== 'object') return;
    if (String(x.attributes?.text ?? '').trim()) n += 1;
    for (const c of x.children ?? []) walk(c);
  };
  walk(tree);
  return n;
}

/**
 * Flutter 自绘层（XComponent 子树）里能读到的非空文本数。
 *
 * 为什么不能直接数整个被测窗口：窗口装饰条（DecorBar）里有一个标题 Text
 * （实测 `Ollama`），数进去就永远 >0，于是"语义没暴露"这个结论永远判不出来。
 * Flutter 的业务文本只可能出现在 XComponent 之内。
 */
export function flutterContentTextCount(tree) {
  if (!tree) return 0;
  if (/^XComponent$/i.test(String(tree.attributes?.type ?? ''))) return semanticTextCount(tree);
  return (tree.children ?? []).reduce((sum, child) => sum + flutterContentTextCount(child), 0);
}

/**
 * 收敛后的窗口树里是否仍能看到阻断页按钮文案。
 *
 * ★ 首启 compatibility check 页（缺 Git 等组件）本身就是 Flutter 语义树的一部分，
 *   文本节点数不为 0，所以"有文本"不能证明已经进了首页。dismissButtons 点击后必须
 *   重新确认它确实消失；仍是可见时继续跑功能点，等于拿阻断页的文案做断言 ——
 *   那是"量具卡在错误的页面上"，不是迁移质量结论。
 */
export function blockerStillVisible(tree, dismissLabels) {
  if (!Array.isArray(dismissLabels) || dismissLabels.length === 0) return null;
  const flat = flattenNodes(tree);
  for (const label of dismissLabels) {
    const hit = flat.find((n) => String(n.attributes?.text ?? '').includes(String(label)));
    if (hit) return String(label);
  }
  return null;
}

/** 功能清单是否依赖文本选择器（textExists / locator.text）。 */
export function manifestUsesText(manifest) {
  const walk = (steps) => (steps ?? []).some((st) => {
    if (st?.locator?.text != null || st?.locator?.textContains != null) return true;
    const ex = st?.expect ?? {};
    return ['textExists', 'textNotExists', 'textContains', 'inputValueContains']
      .some((key) => Boolean(ex[key]?.length));
  });
  return (manifest?.features ?? []).some((f) => walk(f.steps));
}

// ════════════════════════════════════════════════════════════════
// 外部探针（external probe）：不依赖应用 [E2E] 协议，直接用 uitest
// 控件树 + 坐标注入驱动功能清单。下面是纯函数区，全部可单测。
// ════════════════════════════════════════════════════════════════

/** 解析 "[x1,y1][x2,y2]" 形态的 bounds，返回坐标与中心。 */
export function parseBounds(bounds) {
  const m = String(bounds ?? '').match(/\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/);
  if (!m) return null;
  const x1 = Number(m[1]); const y1 = Number(m[2]);
  const x2 = Number(m[3]); const y2 = Number(m[4]);
  return { x1, y1, x2, y2, cx: Math.round((x1 + x2) / 2), cy: Math.round((y1 + y2) / 2) };
}

/** 递归把控件树拍平成节点数组（每个节点保留其 attributes）。 */
export function flattenNodes(node, acc = []) {
  if (!node || typeof node !== 'object') return acc;
  if (node.attributes) acc.push(node);
  const children = node.children ?? node.attributes?.children ?? [];
  if (Array.isArray(children)) for (const c of children) flattenNodes(c, acc);
  return acc;
}

/** 按节点中心所在象限返回区域标签（屏幕中线切四块）。 */
export function regionOf(bounds, screenW, screenH, originX = 0, originY = 0) {
  const b = parseBounds(bounds);
  if (!b) return null;
  // ★ 坐标是**全局**的（多窗口桌面上窗口不在原点）。用绝对 x2/y2 当宽高会把
  //   "窗口在右下角 + 控件在窗口左上" 判成 bottomRight —— 实测 Sidekick 窗口
  //   [740,523][2140,1398]，导航 Dashboard 中心 (796,717) 被判成 bottomLeft，
  //   于是所有 position=topLeft 的选择器全部定位失败。
  //   必须把窗口原点加回来再比中点。
  const midX = originX + screenW / 2;
  const midY = originY + screenH / 2;
  const col = b.cx < midX ? 'L' : 'R';
  const row = b.cy < midY ? 'top' : 'bottom';
  return `${row}${col === 'L' ? 'Left' : 'Right'}`;
}

/**
 * 按 locator 在扁平节点里找节点。
 * 支持 text / textContains / type / position / coords / nth；条件取交集。
 *
 * ★ nth（0 基）：同页存在多个同类控件（典型：登录页两个 TextInput —— 手机号 + 密码）
 *   时，text 型选择器无法区分空值输入框，position 也会被「清空」按钮干扰。
 *   实测 deer：定位第 2 个 TextInput（密码框）只能靠下标，否则总命中手机号框。
 *   nth 越界返回 null（不夹取到最后一个），让调用方明确报「定位失败」而不是点错控件。
 */
export function locateNode(nodes, locator, screenW, screenH, originX = 0, originY = 0) {
  if (!locator || typeof locator !== 'object') return null;
  if (Array.isArray(locator.coords)) {
    return { attributes: { bounds: `[0,0][0,0]`, _synthetic: true }, _coords: locator.coords };
  }
  const nth = Number.isInteger(locator.nth) && locator.nth >= 0 ? locator.nth : 0;
  let seen = 0;
  for (const n of nodes) {
    const a = n.attributes ?? {};
    if (locator.type && a.type !== locator.type) continue;
    const text = String(a.text ?? '');
    if (locator.text !== undefined && text !== locator.text) continue;
    if (locator.textContains !== undefined && !text.includes(locator.textContains)) continue;
    if (locator.position && regionOf(a.bounds, screenW, screenH, originX, originY) !== locator.position) continue;
    if (seen < nth) { seen += 1; continue; }
    return n;
  }
  return null;
}

/**
 * 评估一条 expect 断言，返回 {pass, detail}。纯函数，不碰设备。
 */
export function evalExpectation(tree, expect, screenW, screenH) {
  const nodes = flattenNodes(tree);
  expect ??= {};
  // 空白控件树不是"所有负向断言都成立"，而是没有观测证据。Flutter 语义树尚未
  // 进入 uitest 时，textNotExists/typeNotExists 的 some(...) 必然为 false；
  // 若不在这里拦住，白屏会被当成功能 PASS。
  const treeDependent = ['textExists', 'textNotExists', 'typeExists', 'typeNotExists',
    'nodeCountMin', 'inputValueContains', 'textContains'];
  const unsupported = Object.keys(expect).filter((key) => !treeDependent.includes(key));
  if (unsupported.length) {
    return { pass: false, detail: `断言包含未支持的条件：${unsupported.join('、')}` };
  }
  const onlyRoot = nodes.length > 0
    && nodes.every((n) => String(n.attributes?.type ?? '').toLowerCase() === 'root');
  if ((nodes.length === 0 || onlyRoot) && treeDependent.some((k) => expect?.[k] !== undefined)) {
    return {
      pass: false,
      blocked: true,
      detail: '控件树为空，无法判定',
      evidence: `flattenNodes(tree).length=${nodes.length}；只有根节点时负向断言没有可观测内容，不能据此判 PASS`,
    };
  }
  const texts = nodes.map((n) => String(n.attributes?.text ?? ''));
  const hasText = (s) => texts.some((t) => t.includes(s));
  const failures = [];

  if (expect.textContains !== undefined && !hasText(expect.textContains)) {
    failures.push(`控件树缺少文本「${expect.textContains}」`);
  }
  for (const s of expect.textExists ?? []) {
    if (!hasText(s)) failures.push(`控件树缺少文本「${s}」`);
  }
  for (const s of expect.textNotExists ?? []) {
    if (hasText(s)) failures.push(`控件树不应出现文本「${s}」`);
  }
  if (expect.typeExists) {
    if (!nodes.some((n) => n.attributes?.type === expect.typeExists)) {
      failures.push(`控件树缺少类型「${expect.typeExists}」`);
    }
  }
  if (expect.typeNotExists) {
    if (nodes.some((n) => n.attributes?.type === expect.typeNotExists)) {
      failures.push(`控件树不应出现类型「${expect.typeNotExists}」`);
    }
  }
  if (typeof expect.nodeCountMin === 'number') {
    if (nodes.length < expect.nodeCountMin) failures.push(`节点数 ${nodes.length} < 期望 ${expect.nodeCountMin}`);
  }
  if (expect.inputValueContains) {
    const hit = nodes.some((n) => n.attributes?.type === 'TextInput'
      && String(n.attributes?.text ?? '').includes(expect.inputValueContains));
    if (!hit) failures.push(`输入框值不含「${expect.inputValueContains}」`);
  }
  return { pass: failures.length === 0, detail: failures.join('；') || '断言满足' };
}

/**
 * 探针专用：扫描一段原始 hilog，返回致命命中（复用 V6 的模式表与过滤）。
 * 纯函数。返回 null 表示无致命命中。
 */
export function scanFatalHits(rawLog, bundle) {
  const logText = filterImmuneLogLines(rawLog, bundle);
  const found = [];
  for (const p of LOG_PATTERNS) {
    if (p.severity !== 'fatal') continue;
    const m = logText.match(p.re);
    if (m) {
      const idx = logText.search(p.re);
      found.push({ id: p.id, name: p.name, context: logText.slice(Math.max(0, idx - 80), idx + 200).replace(/\s+/g, ' ') });
    }
  }
  return found.length ? found : null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 设备侧 dumpLayout 并拉回解析为控件树。失败返回 null。 */
async function captureLayout(hdc, projectDir) {
  const r = await run(hdc, ['shell', 'uitest', 'dumpLayout', '-p', '/data/local/tmp/probe-layout.json'],
    { cwd: projectDir, timeoutMs: 60_000 });
  if (!r.ok) return null;
  const cat = await run(hdc, ['shell', 'cat', '/data/local/tmp/probe-layout.json'],
    { cwd: projectDir, timeoutMs: 30_000 });
  try { return JSON.parse(cat.stdout); } catch { return null; }
}

/**
 * 被测窗口的尺寸与原点。
 * ★ 返回 w/h 是**宽高**（x2-x1 / y2-y1），不是右/下边界值：多窗口桌面上窗口
 *   原点不是 (0,0)，拿 x2/y2 当宽高会同时算错尺寸和象限（见 regionOf）。
 */
function screenSizeOf(tree) {
  const b = parseBounds(tree?.attributes?.bounds);
  return b
    ? { x1: b.x1, y1: b.y1, w: b.x2 - b.x1, h: b.y2 - b.y1 }
    : { x1: 0, y1: 0, w: 1280, h: 2832 };
}

/**
 * 构造 hap-sign-tool.jar 的候选路径（纯函数，可单测）。
 * 不能只拼 resolveSdkRoot/default/...：多版本 SDK 根（如 ~/Library/OpenHarmony/Sdk）
 * 下是 20/26 版本目录、没有 default；DevEco 内置 SDK 才是 default 结构。
 */
export function hapSignToolCandidates(hdcPath, sdkRoot) {
  const cands = [];
  // ① 最可靠：从 hdc 所在 toolchains 反推同级 lib
  if (hdcPath) cands.push(path.join(path.dirname(hdcPath), 'lib', 'hap-sign-tool.jar'));
  // ② resolveSdkRoot 的 default 结构
  if (sdkRoot) cands.push(path.join(sdkRoot, 'default', 'openharmony', 'toolchains', 'lib', 'hap-sign-tool.jar'));
  // ③ DevEco 平台默认内置 SDK
  const devRoot = process.platform === 'darwin'
    ? '/Applications/DevEco-Studio.app/Contents'
    : process.platform === 'win32'
      ? 'C:\\Program Files\\Huawei\\DevEco Studio'
      : path.join(os.homedir(), 'deveco-studio');
  cands.push(path.join(devRoot, 'sdk', 'default', 'openharmony', 'toolchains', 'lib', 'hap-sign-tool.jar'));
  return [...new Set(cands)];
}

/** 设备侧：在候选路径与 SDK 版本目录下找到实际存在的 hap-sign-tool.jar。 */
export async function locateHapSignTool(hdcPath, sdkRoot) {
  for (const c of hapSignToolCandidates(hdcPath, sdkRoot)) {
    if (await isFile(c)) return c;
  }
  // 多版本根：枚举根下的版本目录（20/26/...），在各自 toolchains/lib 下找
  if (sdkRoot && await isDir(sdkRoot)) {
    let entries = [];
    try { entries = await readdir(sdkRoot, { withFileTypes: true }); } catch { /* 忽略 */ }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const c = path.join(sdkRoot, e.name, 'openharmony', 'toolchains', 'lib', 'hap-sign-tool.jar');
      if (await isFile(c)) return c;
    }
  }
  return null;
}

/**
 * 按控件树文本特征判断当前屏幕（纯函数，可单测）：
 * home / drawer / settings / subpage。
 */
export function classifyScreen(tree, home = null) {
  const nodes = flattenNodes(tree);
  const texts = nodes.map((n) => String(n.attributes?.text ?? ''));
  const has = (s) => texts.some((t) => t.includes(s));
  // 自定义 home 标记优先：不同 App 的主界面文案不可能写死在工具里。
  if (home?.textExists?.length && home.textExists.some((s) => has(s))) return 'home';
  if (home?.typeExists && nodes.some((n) => n.attributes?.type === home.typeExists)) return 'home';
  if (has('导航菜单')) return 'drawer';
  // settings 必须同时有主机地址与设置分区入口 —— 主界面 SnackBar 文案
  // 「没有填写主机地址…」也含"主机地址"，只看单串会误判，导致 goHome 在主界面乱 back。
  if (has('主机地址') && (has('行为') || has('界面') || has('导出'))) return 'settings';
  if (has('模型选择')) return 'home';
  return 'subpage';
}

/**
 * 设备侧：无论当前在哪一层，连续 back 直到回到主界面（home）。
 * 最多 4 次，避免在异常状态下无限回退。
 */
/**
 * 是否应该按 Back。
 * ★ 没有 home 标记时，未知页面**不能盲按 Back**：那会把 App 直接退到桌面，
 *   后续所有功能点都会以"goHome 失败"收场（Lite 的 lite_accept 实测）。
 *   只有明确识别出 drawer/settings 才按 Back。
 */
export function shouldPressBack(screen, hasHomeMarker) {
  if (screen === 'home') return false;
  if (!hasHomeMarker && screen === 'subpage') return false;
  return true;
}

/**
 * 把被测应用重新激活到最前（纯函数只造命令，供 S30 单测）。
 * ★ 实测动机（HarmonyOS PC 7.0.0.109 / API 26）：
 *   桌面可能随时弹出别的程序并抢走焦点（RustDesk 密码框、ToDesk、WorkBuddy 等），
 *   被测 Flutter 窗口被压在下面时，uitest dumpLayout 只吐出**被遮挡后的可见条带**
 *   （ContainerModal 高度从 1286 变成 59），坐标点击也会落到别家窗口上 ——
 *   功能点会以"点击定位失败/断言缺文本"收场，但根因是量具没在最前面，不是迁移缺陷。
 *   每个 feature 开始前 `aa start` 一次把被测 Ability 重新置顶（实测不会重置
 *   底部 tab 状态），点击与读树才落在被测窗口上。
 */
export function raiseAbilityArgv(bundle, ability = 'EntryAbility') {
  if (!bundle) return null;
  return ['shell', 'aa', 'start', '-a', ability, '-b', bundle];
}

/**
 * 置顶是否真的生效：把整桌面各窗口的可见高度拉出来，看被测窗口有没有被压成"条带"。
 *
 * ★ 真机动机（HarmonyOS PC 7.0.0.109 / API 26）：桌面随时会弹出别的程序（RustDesk、
 *   ToDesk、WorkBuddy、AI 助手…）并抢走焦点。被压住的 Flutter 窗口在 dumpLayout 里
 *   只剩一条可见条带（实测窗口根节点高度 1286 → 59），此时：
 *     - 坐标点击落到别家窗口上；
 *     - 文本断言只能读到条带里那几个节点。
 *   只看"窗口在不在树里"判不出这种状态（条带也在树里），必须比较**高度**。
 *   参照系取"非桌面应用窗口"的最大高度：桌面/状态栏节点（com.ohos.sceneboard、
 *   空 bundleName）本身就比应用窗口小或大，混进来会让比例失真。
 */
export function isDesktopChrome(window) {
  const bundles = Array.isArray(window?.bundles) ? window.bundles : [];
  if (bundles.length === 0) return true; // 空 bundleName = 桌面根/装饰层
  return bundles.every((b) => /^com\.ohos\.(sceneboard|desktop)$/.test(String(b)));
}

/** 每个 hostWindowId 的可见高度与所属 bundle（取该窗口内最大 bounds 高度）。 */
export function windowHeightProfile(tree) {
  const m = new Map();
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    const a = n.attributes ?? {};
    const key = String(a.hostWindowId ?? '');
    const b = parseBounds(a.bounds);
    if (b) {
      const e = m.get(key) ?? { hostWindowId: key, height: 0, bundles: new Set() };
      e.height = Math.max(e.height, b.y2 - b.y1);
      if (a.bundleName) e.bundles.add(String(a.bundleName));
      m.set(key, e);
    }
    for (const c of n.children ?? []) walk(c);
  };
  walk(tree);
  return [...m.values()].map((e) => ({ hostWindowId: e.hostWindowId, height: e.height, bundles: [...e.bundles] }));
}

/**
 * 置顶判定（纯函数，供 S32 正负单测）。
 * occluded=true 时调用方应重新 `aa start`（用户手动最小化/别的程序抢焦点都能自愈）。
 * 参照高度按"应用窗口"取，避免拿桌面根节点（1920px）当分母把正常窗口判死。
 */
export function occlusionVerdict(tree, bundleName, ratio = 0.5) {
  if (!tree || typeof tree !== 'object') return { occluded: true, reason: '控件树为空', appHeight: 0, refHeight: 0 };
  const target = String(bundleName ?? '');
  if (!target) return { occluded: false, reason: '没有 bundleName，不做置顶判定', appHeight: 0, refHeight: 0 };
  const profile = windowHeightProfile(tree);
  const ours = profile.filter((w) => w.bundles.includes(target));
  if (ours.length === 0) return { occluded: true, reason: '控件树里没有被测窗口', appHeight: 0, refHeight: 0 };
  const appHeight = Math.max(...ours.map((w) => w.height));
  const appRefs = profile.filter((w) => !isDesktopChrome(w) && !w.bundles.includes(target)).map((w) => w.height);
  const refHeight = appRefs.length ? Math.max(...appRefs) : 0;
  if (!(appHeight > 0) || !(refHeight > 0)) {
    // 只有自己一个应用窗口，或拿不到 bounds：没有可比对象，不能据此判"被遮挡"。
    return { occluded: false, reason: '无可比参照窗口', appHeight, refHeight };
  }
  if (appHeight >= refHeight * ratio) {
    return { occluded: false, reason: `高度 ${appHeight} >= ${Math.round(refHeight * ratio)}（参照 ${refHeight}）`, appHeight, refHeight };
  }
  return { occluded: true, reason: `窗口被压成条带 ${appHeight}/${refHeight}`, appHeight, refHeight };
}

/**
 * V7 是否要「置顶后重抓控件树」（纯函数，供 S33 正负单测）。
 *
 * ★ 为什么只重试这两类：
 *   ① 树里没有被测窗口（matched=false）—— 可能是应用没起来，也可能是窗口被别家
 *      程序完全盖住；先 `aa start` 一次再判，避免把"被挡住"记成"白屏"。
 *   ② 命中但高度被压成条带（occluded=true）—— 此时树是残缺的，继续判 XComponent
 *      等于拿半棵树下结论。
 *   正常可见的树**不重试**：否则每个工程白等 1.2s×2，且 aa start 会平白打断
 *   输入焦点。XComponent 缺失也不重试 —— 那是应用自己的白屏，置顶改变不了结论。
 *   到 maxAttempts 必须停，防止窗口真被钉住时无限重抓。
 */
export function shouldRetryLayoutForForeground({ scoped, verdict, attempt, maxAttempts = 3 } = {}) {
  if (!(attempt < maxAttempts)) return false;
  if (!scoped || scoped.matched !== true) return true;
  return verdict?.occluded === true;
}

/**
 * 功能清单是否要求"先清空应用数据再冷启动"（manifest.clearAppData）。
 *
 * ★ 真机动机（l2_wonderous）：首启 onboarding intro 只在 data 目录为空时出现，
 *   而 `hdc install -r` 保留应用数据。第二次跑功能清单时 intro 断言必失败 ——
 *   同一份清单两次运行结果不同，就不叫验收。声明式清理把"首次启动"变成可复现前置条件。
 * 只认严格布尔 true：写成 "yes"/1 说明清单作者以为清了、实际没清，必须红而不是静默通过。
 */
export function shouldClearAppData(manifest, bundle) {
  return Boolean(bundle) && manifest?.clearAppData === true;
}

/** 设备侧清理应用数据的 argv（纯函数）。bm clean -d 只删 data，不卸载、不需要重装。 */
export function clearAppDataArgv(bundle) {
  if (!bundle) return null;
  return ['shell', 'bm', 'clean', '-n', String(bundle), '-d'];
}

/**
 * 设备侧：把被测应用置顶，并**验证置顶真的生效**（最多 3 次）。
 * 返回是否最终确认置顶（拿不到控件树时退回"命令是否发出"）。
 */
async function raiseApp(hdc, projectDir, bundle) {
  const argv = raiseAbilityArgv(bundle);
  if (!argv) return false;
  let lastOk = false;
  let verdict = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const r = await run(hdc, argv, { cwd: projectDir, timeoutMs: 30_000 });
    lastOk = r.ok;
    await sleep(attempt === 1 ? 1200 : 900);
    const tree = await captureLayout(hdc, projectDir);
    if (!tree) continue;
    verdict = occlusionVerdict(tree, bundle);
    if (!verdict.occluded) return true;
  }
  return lastOk;
}

async function goHome(hdc, projectDir, manifest = null, bundle = null) {
  await raiseApp(hdc, projectDir, bundle);
  const home = manifest?.home ?? null;
  const hasHomeMarker = Boolean(home?.textExists?.length || home?.typeExists);
  for (let i = 0; i < 4; i += 1) {
    const tree = await captureLayout(hdc, projectDir);
    if (!tree) return false;
    const scoped = scopeTreeToBundle(tree, bundle);
    if (!scoped.matched) return false;
    const screen = classifyScreen(scoped.tree, home);
    if (!shouldPressBack(screen, hasHomeMarker)) return true;
    const back = await run(hdc, ['shell', 'uitest', 'uiInput', 'keyEvent', 'Back'],
      { cwd: projectDir, timeoutMs: 30_000 });
    if (!back.ok) return false;
    await sleep(900);
  }
  const finalTree = scopeTreeToBundle(await captureLayout(hdc, projectDir), bundle);
  return finalTree.matched && !shouldPressBack(classifyScreen(finalTree.tree, home), hasHomeMarker);
}

/**
 * 外部探针主执行：按功能清单逐 feature 驱动 uitest，结合 hilog 给出四态结果。
 * 每个 feature 开始前回到主界面并清空 hilog，使功能点独立可重入、日志可精确归因。
 */
export async function runExternalProbe(hdc, manifest, projectDir, bundle, {
  command = run, layout = captureLayout, pause = sleep, raise = raiseApp, home = goHome,
} = {}) {
  const results = [];
  // 阻断页处置轨迹：无论 SKIP 还是正常执行都要落进结果，否则复核时看不到
  // "为什么这次能进首页"。数组额外挂一个同名属性，随 features.json 一起归档。
  const dismissTrail = [];
  const withTrail = (steps) => [...dismissTrail.map((t) => `blocker: ${t}`), ...steps];

  // ★ 先判定"这个应用的控件树能不能被外部探针读"（P-169/P-170）。
  //   Flutter 的语义节点走 ArkUI_AccessibilityProvider（虚拟无障碍节点），
  //   `uitest dumpLayout` 枚举的是组件树，实测被测窗口里只剩下 31 个节点、
  //   1 条文本（窗口标题），业务文本一条都看不到。此时按文本断言必然 15/15 全红，
  //   但红的原因是**量具读不到**，不是功能坏了 —— 把这种情况记成 FAIL 等于用
  //   量具缺陷给迁移质量扣分。正确做法：逐条记 SKIP（无结论、剔出分母），
  //   并在 detail 里指明要改用应用内 [E2E] 探针。
  const skipAll = (reason) => {
    const rows = (manifest.features ?? []).map((f) => ({
      id: f.id, name: f.name, category: f.category, capability: f.capability,
      status: 'SKIP', logClean: null, ms: 0, detail: reason, steps: withTrail([]),
    }));
    rows.dismissTrail = [...dismissTrail];
    return rows;
  };

  // ★ 探针入口先置顶一次：V9 的 aa start 之后到探针开始之间可能被别的窗口抢焦点。
  await raise(hdc, projectDir, bundle);
  const preTree = await layout(hdc, projectDir);
  if (!preTree) return skipAll('控件树抓取失败（dumpLayout 无返回）—— 无法执行外部探针，不计入分母');
  const preScope = scopeTreeToBundle(preTree, bundle);
  if (!preScope.matched) {
    const inv = windowInventory(preTree)
      .map((w) => `win=${w.hostWindowId || '-'}(${w.bundles.join(',') || '?'},${w.nodes}节点)`).join('；');
    return skipAll(`控件树里找不到被测应用窗口（${preScope.reason}）；窗口清单：${inv}`);
  }
  // ★ 首启阻断页优先于能力判定（真机实测 sidekick）：
  //   compatibility check 页（缺 Git 等组件）也是 Flutter 语义树的一部分，
  //   文本节点数不为 0，但它**不是首页**。清单里的 dismissButtons 是真实
  //   用户路径上的按钮（Ignore / Skip），点击由被应用自己的 onPressed 推进状态，
  //   不改业务代码；绝不能用 Back —— 那会在阻断页把 Ability 直接收到后台。
  let scopeTree = preScope.tree;
  const dismissLabels = Array.isArray(manifest.dismissButtons) ? manifest.dismissButtons : [];
  for (let round = 0; round < 6 && dismissLabels.length; round += 1) {
    const flat = flattenNodes(scopeTree);
    const hit = dismissLabels
      .map((label) => ({ label, node: flat.find((n) => String(n.attributes?.text ?? '').includes(String(label))) }))
      .find((x) => x.node);
    if (!hit) break;
    const b = parseBounds(hit.node.attributes.bounds);
    if (!b) break;
    const r = await command(hdc, ['shell', 'uitest', 'uiInput', 'click', String(b.cx), String(b.cy)],
      { cwd: projectDir, timeoutMs: 30_000 });
    dismissTrail.push(`click(${hit.label},${b.cx},${b.cy}) rc=${r.code}`);
    await pause(900);
    const fresh = await layout(hdc, projectDir);
    if (!fresh) { dismissTrail.push('redump-failed'); break; }
    const sc = scopeTreeToBundle(fresh, bundle);
    if (!sc.matched) { dismissTrail.push('scope-lost'); break; }
    scopeTree = sc.tree;
  }

  const stillBlocked = blockerStillVisible(scopeTree, dismissLabels);
  if (stillBlocked) {
    return skipAll(`首启阻断页未解除（仍可见「${stillBlocked}」）：`
      + `${dismissTrail.join(' → ') || '未执行 dismiss 点击'}；功能点未执行，不计入分母`);
  }

  const textNodes = flutterContentTextCount(scopeTree);
  if (manifestUsesText(manifest) && textNodes === 0) {
    return skipAll('被测窗口的 Flutter 语义节点未进入 uitest 控件树（非空文本 0 条），'
      + '文本选择器在该应用上不可用 —— 改用应用内 [E2E] 探针；本次不计入分母');
  }

  for (const feature of manifest.features ?? []) {
    const t0 = Date.now();
    let status = 'PASS';
    let failDetail = '';
    let logClean = null;
    const stepLog = [];

    // 每个功能点先回到主界面，保证独立可重入（F15 等显式声明 reset=false 的除外）
    if (feature.reset !== false) {
      const homed = await home(hdc, projectDir, manifest, bundle);
      stepLog.push(`goHome=${homed}`);
      if (!homed) {
        results.push({
          id: feature.id, name: feature.name, category: feature.category, capability: feature.capability,
          status: 'FAIL', logClean: null, ms: Date.now() - t0,
          detail: '无法回到主界面（goHome 失败）', steps: stepLog,
        });
        continue;
      }
    }

    const resetLog = await command(hdc, ['shell', 'hilog', '-r'], { cwd: projectDir, timeoutMs: 20_000 });

    try {
      for (const step of feature.steps ?? []) {
        const raw = await layout(hdc, projectDir);
        if (!raw) { status = 'FAIL'; failDetail = '控件树抓取失败（dumpLayout 无返回）'; break; }
        const sc = scopeTreeToBundle(raw, bundle);
        if (!sc.matched) {
          status = 'FAIL';
          failDetail = `控件树里找不到被测应用窗口（${sc.reason}）—— 拒绝在别家窗口上执行点击`;
          break;
        }
        const tree = sc.tree;
        const screen = screenSizeOf(tree);
        const { w, h } = screen;
        const flat = flattenNodes(tree);

        if (step.action === 'click') {
          const node = locateNode(flat, step.locator, w, h, screen.x1, screen.y1);
          if (!node) { status = 'FAIL'; failDetail = `点击定位失败：${JSON.stringify(step.locator)}`; break; }
          const c = node._coords ?? (() => { const b = parseBounds(node.attributes.bounds); return [b.cx, b.cy]; })();
          const r = await command(hdc, ['shell', 'uitest', 'uiInput', 'click', String(c[0]), String(c[1])],
            { cwd: projectDir, timeoutMs: 30_000 });
          stepLog.push(`click(${c[0]},${c[1]}) rc=${r.code}`);
          if (!r.ok) { status = 'FAIL'; failDetail = `点击失败（rc=${r.code}）`; break; }
          await pause(900);
        } else if (step.action === 'inputText') {
          // ★ inputText 是唯一"命令成功但字没进去"的动作：
          //   `uitest uiInput inputText` 在焦点/软键盘就绪前会 rc=0 却丢字。
          //   单次发送 + 固定 sleep 因此在跨进程重跑时不可复现 ——
          //   实测同一条命令第一次 15/15 全 PASS，第二次 F13 FAIL（读回不含预期文本）。
          //   判据改成"以读回值为准"：发 → 重新 dumpLayout → 读回含预期才算成功，
          //   最多重发 3 次；命令返回码只进日志，不作为成功依据。
          let typed = false;
          let lastRc = null;
          const locator = { type: 'TextInput', nth: step.index ?? 0, ...step.locator };
          for (let attempt = 1; attempt <= 3 && !typed; attempt += 1) {
            const treeNow = await layout(hdc, projectDir);
            if (!treeNow) { lastRc = 'dump-failed'; break; }
            const current = scopeTreeToBundle(treeNow, bundle);
            const nodeNow = current.matched
              ? locateNode(flattenNodes(current.tree), locator, w, h, screen.x1, screen.y1)
              : null;
            if (!nodeNow || nodeNow.attributes?.type !== 'TextInput') { lastRc = 'locate-failed'; break; }
            const b = parseBounds(nodeNow.attributes.bounds);
            if (!b) { lastRc = 'invalid-bounds'; break; }
            const r = await command(hdc, ['shell', 'uitest', 'uiInput', 'inputText',
              String(b.cx), String(b.cy), step.text], { cwd: projectDir, timeoutMs: 30_000 });
            lastRc = r.code;
            await pause(700);
            const after = scopeTreeToBundle(await layout(hdc, projectDir), bundle);
            typed = r.ok && after.matched && flattenNodes(after.tree).some((n) =>
              n.attributes?.type === 'TextInput' && n.attributes.bounds === nodeNow.attributes.bounds
              && String(n.attributes.text ?? '').includes(step.text));
            stepLog.push(`inputText@(${b.cx},${b.cy}) attempt=${attempt} rc=${r.code} readback=${typed}`);
          }
          if (!typed) {
            status = 'FAIL';
            failDetail = `输入未生效：重发 3 次后仍读回不含「${step.text}」（末次 rc=${lastRc}）`;
            break;
          }
        } else if (step.action === 'back') {
          const back = await command(hdc, ['shell', 'uitest', 'uiInput', 'keyEvent', 'Back'],
            { cwd: projectDir, timeoutMs: 30_000 });
          stepLog.push(`back rc=${back.code}`);
          if (!back.ok) { status = 'FAIL'; failDetail = `返回失败（rc=${back.code}）`; break; }
          await pause(900);
        } else if (step.action === 'restart') {
          if (bundle) {
            const stop = await command(hdc, ['shell', 'aa', 'force-stop', bundle], { cwd: projectDir, timeoutMs: 20_000 });
            if (!stop.ok) { status = 'FAIL'; failDetail = `停止应用失败（rc=${stop.code}）`; break; }
            const start = await command(hdc, ['shell', 'aa', 'start', '-a', 'EntryAbility', '-b', bundle],
              { cwd: projectDir, timeoutMs: 20_000 });
            if (!start.ok) { status = 'FAIL'; failDetail = `启动应用失败（rc=${start.code}）`; break; }
          }
          stepLog.push('restart');
          await pause(4500);
        } else if (step.action === 'assert') {
          const ev = evalExpectation(tree, step.expect, w, h);
          stepLog.push(`assert: ${ev.detail}`);
          if (!ev.pass) { status = 'FAIL'; failDetail = ev.detail; break; }
        }
      }
    } catch (e) {
      status = 'FAIL';
      failDetail = `探针执行异常：${e.message}`;
    }

    // 该功能点期间的致命日志检查
    const logR = await command(hdc, ['shell', 'hilog', '-x'], { cwd: projectDir, timeoutMs: 30_000 });
    const fatal = logR.ok && scanFatalHits(`${logR.stdout}\n${logR.stderr}`, bundle);
    stepLog.push(`hilog -r rc=${resetLog.code}; -x rc=${logR.code}`);
    if (resetLog.ok && logR.ok) logClean = !fatal;
    else if (status === 'PASS') {
      status = 'FAIL';
      failDetail = '未能获取本轮可归属的 hilog';
    }
    if (fatal) {
      logClean = false;
      if (status === 'PASS') {
        status = 'FAIL';
        failDetail = `日志致命命中：${fatal.map((f) => f.name).join('、')}`;
      }
    }

    results.push({
      id: feature.id,
      name: feature.name,
      category: feature.category,
      ...capabilityFields(feature, 'uitest'),
      status,
      logClean,
      ms: Date.now() - t0,
      detail: failDetail || 'ok',
      steps: withTrail(stepLog),
    });
  }
  results.dismissTrail = [...dismissTrail];
  return results;
}

/** 在 ohos/ 下找已签名的 hap，挑最新那个。 */
/**
 * 猜 hap 路径。
 *
 * ★ 必须搜两个根，不能只搜 ohos/：
 *   `flutter build hap` 把产物放在 `<工程根>/build/ohos/hap/entry-default-signed.hap`，
 *   而不是 ohos/ 里。第一版只 walk(ohos)，于是构建明明成功，
 *   V3（安装）却因为"找不到 hap"判失败、V2b 与 V5 连带 skip —— 一次误判连坐三项。
 */
export async function guessHapPath(projectDir) {
  const { walk, HAP_WALK_SKIP } = await import('./shared/utils.mjs');
  // P-242：module 的第二根是 `.ohos/`（hvigor 输出在 `.ohos/entry/build/...`）
  const roots = [path.join(projectDir, 'build'), path.join(projectDir, 'ohos'), path.join(projectDir, '.ohos')];
  const haps = [];
  for (const root of roots) {
    if (!(await isDir(root))) continue;
    haps.push(...(await walk(root, { maxDepth: 8, skip: HAP_WALK_SKIP })).filter((f) => f.endsWith('.hap')));
  }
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
export async function guessBundleName(projectDir) {
  // 普通 hap 工程是 <project>/ohos/AppScope/app.json5；
  // `flutter create --template=module` 的混合工程把 ohos 根放在 <project>/.ohos/。
  // 只认 ohos/ 会让 V2b/V7 拿不到 bundleName —— 真机实测 L4 样板：V7 直接报
  // 「控件树里找不到被测应用 (未知 bundleName) 的窗口」，功能判定全部落空。
  //
  // P-242：优先级交给共享解析器 —— module 必须优先 `.ohos`，否则一旦工程里
  // 残留历史误生成的 `ohos/`，就会读到那个空壳的 bundleName。
  const preferred = await resolveOhosPlatformDir(projectDir);
  const order = [];
  const pushRel = (rel) => { if (!order.includes(rel)) order.push(rel); };
  pushRel(preferred.rel);
  pushRel('ohos');
  pushRel('.ohos');
  for (const rel of order) {
    const t = await readText(path.join(projectDir, rel, 'AppScope', 'app.json5'));
    if (!t) continue;
    const found = t.match(/"bundleName"\s*:\s*"([^"]+)"/)?.[1];
    // bundleName 是工程里的不可信输入：不合法直接抛错，绝不带进设备侧命令。
    if (found) return assertBundleName(found);
  }
  return null;
}

/**
 * 进程死了，**原因**才是要交付的东西。
 *
 * 这条是实测补上的：V5 一开始只写"进程不存在 —— 启动即崩溃（看 V6 的 hilog）"。
 * 而那次崩溃是 **native abort**，hilog 里干干净净（V6 全绿），
 * 真正的死因只在 faultlogger 的 cppcrash 日志里：
 *
 *   LastFatalMessage:[default] [LoadJSPandaFile] load hsp failed,
 *     hsp name:com.example.auto_sign/entry, errorMsg:Get shared HspPath failed
 *
 * 一句话就指出根因：改过 bundleName 但没清构建缓存，hap 里残留旧包名的 HSP 引用。
 * 没有这一行，读报告的人只会看到"启动即崩"，然后去翻 Dart 代码。
 *
 * 所以：V5 失败时必须顺手把 cppcrash / jscrash 的 LastFatalMessage 带出来。
 */
async function readCrashReason(hdc, bundle, cwd) {
  const pick = await run(
    hdc,
    ['shell', `ls -t /data/log/faultlog/faultlogger/ | grep -E "(cpp|js)crash-${bundle}-" | head -1`],
    { cwd, timeoutMs: 20_000 },
  );
  const rawName = pick.stdout.trim().split('\n').pop()?.trim();
  if (!rawName) return '（faultlogger 中无该应用的崩溃日志：可能是装完从未启动，或日志已轮转）';
  // 文件名来自设备输出，拼进下一条 cat 命令前必须白名单（拒绝 / 与 ..）。
  let name;
  try {
    name = assertFaultLogName(rawName);
  } catch {
    return `（faultlogger 返回了非法文件名，已拒绝读取：${JSON.stringify(rawName)}）`;
  }

  const cat = await run(
    hdc,
    ['shell', `cat /data/log/faultlog/faultlogger/${name}`],
    { cwd, timeoutMs: 30_000 },
  );
  const text = cat.stdout ?? '';
  const fatal = text.match(/LastFatalMessage:\s*(.+)/)?.[1]?.trim() ?? null;
  const sig = text.match(/Reason:\s*(.+)/)?.[1]?.trim() ?? null;
  const parts = [`崩溃日志=${name}`];
  if (sig) parts.push(`信号=${sig}`);
  if (fatal) parts.push(`致命信息=${fatal}`);
  // 附一条可执行的提示，避免只报现象不给方向
  if (fatal && /load hsp failed|HspPath/i.test(fatal)) {
    parts.push('判据=hap 内残留了旧 bundleName 的 HSP 引用，通常是改过 bundleName 却没 flutter clean 就重建');
  }
  return parts.join('；');
}

/**
 * V2c 适用范围与结论（纯函数，供 S27 正负单测）。
 *
 * 只在 V2b 明确 skip（本机缺 hap-sign-tool.jar）时启用；
 * V2b pass 说明已经能独立验签，"替代"就多余；V2b fail 更不能被替代掉。
 * 启用后还要两个正向事实同时成立：构建标记 signed=true、V3 安装成功。
 */
export function v2cVerdict({ v2bStatus, installed }) {
  if (v2bStatus !== 'skip') return { applicable: false, reason: 'V2b 未 skip，无需替代' };
  return {
    applicable: true,
    decide: (signedCount) => ({
      status: signedCount > 0 && installed === true ? 'pass' : 'skip',
      detail: signedCount > 0 && installed === true
        ? `build.json 标记 ${signedCount} 个已签名 hap，且 V3 安装成功；不等于独立验签，但足以排除"签名无效"这一分支`
        : `构建产物未标记已签名（${signedCount} 个）或安装未成功，无法替代 V2/V2b`,
    }),
  };
}

/**
 * 读 build.json 的 hapArtifacts，返回"已签名产物"证据。
 * 只用于 V2c 的等价替代，不参与 V2/V2b 自身的判定。
 */
async function readSignedHapEvidence(projectDir) {
  const p = path.join(projectDir, '.flutter-ohos', 'build.json');
  const res = await readJson(p);
  const arts = Array.isArray(res.value?.hapArtifacts) ? res.value.hapArtifacts : [];
  const signed = arts.filter((a) => a.signed === true);
  const lines = [
    `来源：${p}`,
    `hapArtifacts=${arts.length}，signed=${signed.length}`,
    ...signed.slice(0, 3).map((a) => `  ${a.rel ?? a.path ?? '?'}（${a.size ?? '?'} bytes）`),
  ];
  return { signed, evidence: lines.join('\n') };
}

/**
 * V10 的关键性判定。
 * 默认 critical=true：外部探针全 SKIP 时必须卡闸门（没测不等于通过）。
 * 只有 run_pipeline 明确声明"后面还有应用内 E2E 阶段"时才允许降级为
 * 非关键项 —— 此时 features.json 会被 e2e_probe 的真实测量覆盖，闸门由
 * e2e 阶段自己把关；绝不能在没有替代测量时放行。
 */
export function v10Priority({ deferFeatures } = {}) {
  return deferFeatures === true
    ? { critical: false, deferred: 'e2e-probe' }
    : { critical: true, deferred: null };
}

async function finish(report, outDir, extra) {
  const summary = report.summary();
  // ★ reason 必须把"关键项被跳过"也说出来。
  //   只报 failed 会让人以为"修好这几项就能过"，而 skip 的项是**没验**，
  //   修 V3 不会让 V2（签名未验）变成已验证。两件事要分开说清。
  const reasons = [];
  if (summary.criticalFailed.length) reasons.push(`关键检查失败：${summary.criticalFailed.join('、')}`);
  if (summary.criticalSkipped?.length) reasons.push(`关键检查未验证：${summary.criticalSkipped.join('、')}（skip 不等于通过）`);
  // 被等价替代的 skip 要写在 reason 里：读者必须能一眼看出
  // "V2 没跑，但不是漏验 —— 是 V2b 用更强的方式验过了"，而不是以为它被静默忽略了。
  const substNote = summary.substitutedSkips?.length
    ? `等价替代：${summary.substitutedSkips.join('、')}（被替代项未执行，由后者提供证据）`
    : null;
  const payload = {
    ...report.toJSON(),
    ...extra,
    conclusion: summary.gateOpen ? 'verified' : 'failed',
    gate: {
      id: 'Gate4(device)',
      name: '设备验证',
      open: summary.gateOpen,
      reason: summary.gateOpen
        ? `安装 / 冷启 / 日志免疫 / 控件树 四项关键检查全部通过${substNote ? `；${substNote}` : ''}`
        : `${reasons.join('；')}。注意：日志命中即失败，即使 UI 看起来正常`,
      substitutions: summary.substitutedSkips ?? [],
      nextAction: summary.gateOpen
        ? `生成评测报告：node scripts/eval_report.mjs --dir ${outDir} --project ${report.meta.project}`
        : '按失败项归因：编译期漏检 → 回阶段 3；权限缺失 → 补 module.json5；能力不支持 → 转 T3 降级',
    },
  };
  await ensureDir(outDir);
  await writeJson(path.join(outDir, ARTIFACTS.verification ?? 'verification-report.json'), payload);
  await emit(payload, { exitCode: summary.gateOpen ? 0 : 1 });
}

if (isCliEntry(import.meta.url)) mainFn().catch(async (e) => {
  await emit({
    schema: 'flutter-ohos-expert/verify-device@1',
    ok: false,
    error: e?.message ?? String(e),
    stack: e?.stack ?? '',
  }, { exitCode: 2 });
});
