#!/usr/bin/env node
/**
 * build_api_index.mjs — 阶段 3 · 把鸿蒙 SDK 变成可检索的知识库
 *
 * 这是「Android/iOS 原生 API → 鸿蒙 API 语义映射」的落地基础。
 *
 * **核心事实（本机实测）**：鸿蒙 SDK 自带完整的 API 类型声明，且元数据全部可机器提取。
 * 我们不需要"设计一套检索方案"，而是"把 SDK 本身变成可检索的知识库"。
 *
 *   本机实测（API 26 / OpenHarmony）：
 *     .d.ts 总数                2174（ets/）+ 223（hms/）= 2397；全 SDK 含 previewer 等共 4174
 *     ets/api/ 顶层模块          470 个（@ohos.*.d.ts）
 *     带 @kit 分类标注            28 个 Kit
 *     带 @syscap 能力域标注      31070 处
 *     带 @permission 权限标注     2136 处
 *     带 @since 版本标注         31620 处
 *     带 @useinstead 废弃替代     3712 处
 *     带 @throws 错误码说明      23350 处
 *     注释语言                   全英文（含中文文件数 = 0）
 *
 * 产出四份索引：
 *   by-capability.json   syscap → 模块列表（按能力域聚类）
 *   by-module.json       模块 → { kit, syscap, permission[], since, 导出符号[] }
 *   symbols.jsonl        每个导出符号一行（模块/符号/签名/since/permission/throws）
 *   names.zh.json        ★ 中文语义桥（人工维护，唯一非自动项；本脚本只生成骨架种子）
 *
 * **检索是三步收敛，不是一次全库 grep**：
 *   ① 能力域定位  Android API 名 → syscap 候选（如 Camera.Core / MultiMedia.Vibrator）
 *   ② 模块内检索  syscap 对应的少数几个模块内 grep 符号名
 *   ③ 签名核对    取完整参数/返回值/抛出错误码，进入生成模板
 *
 * 用法：
 *   node build_api_index.mjs [--sdk <SDK根>] [--out <dir>] [--only camera,vibrator] [--stats]
 */

import path from 'node:path';
import { readdir, readFile } from 'node:fs/promises';
import {
  isDir, isFile, readText, readJson, emit, parseArgs, main, ensureDir, writeJson,
  exists, formatSdkVersion,
  isCliEntry,
} from './shared/utils.mjs';

// ─────────────────────────────────────────────────────────────
// JSDoc 元数据提取
// ─────────────────────────────────────────────────────────────

/**
 * 从一段文本里提取紧邻的 JSDoc 块（`/** ... *\/`）。
 *
 * @param {string[]} lines 全部行
 * @param {number} declLine 声明所在行号（0-based）
 * @returns {{doc:string, startLine:number, endLine:number}}
 */
function precedingJsdoc(lines, declLine) {
  // 从声明行往上找最近的 `*/`
  let i = declLine - 1;
  while (i >= 0 && lines[i].trim() === '') i -= 1;
  if (i < 0 || !lines[i].trim().endsWith('*/')) return { doc: '', startLine: -1, endLine: -1 };
  const end = i;
  let j = i;
  while (j >= 0 && !lines[j].trim().startsWith('/**')) j -= 1;
  if (j < 0) return { doc: '', startLine: -1, endLine: -1 };
  return {
    doc: lines.slice(j, end + 1).join('\n'),
    startLine: j + 1,
    endLine: end + 1,
  };
}

/**
 * 解析 JSDoc 里的结构化标注。这些全部是可机器提取的。
 *
 * 实测样例（@ohos.multimedia.camera.d.ts, setFlashMode）：
 *   @param { FlashMode } flashMode - Flash mode...
 *   @throws { BusinessError } 7400103 - Session not config.
 *   @syscap SystemCapability.Multimedia.Camera.Core
 *   @since 11
 */
export function parseJsdoc(doc) {
  const meta = {
    kit: null,
    syscap: [],
    permission: [],
    since: null,
    deprecated: null,
    useinstead: null,
    throws: [],
    atomicservice: null,
    systemapi: false,
    description: '',
  };
  if (!doc) return meta;

  const lines = doc.split('\n');
  // 描述：第一个 @tag 之前的文本
  const descLines = [];
  for (const l of lines) {
    const t = l.replace(/^\s*\*?\s?/, '').replace(/\*\/\s*$/, '').trim();
    if (t.startsWith('@')) break;
    if (t && !t.startsWith('/**')) descLines.push(t);
  }
  meta.description = descLines.join(' ').trim().slice(0, 500);

  const re = /@(\w+)(?:\s+(.*))?$/gm;
  for (const line of lines) {
    const t = line.replace(/^\s*\*?\s?/, '').trim();
    if (!t.startsWith('@')) continue;

    let m = t.match(/^@kit\s+(\S+)/);
    if (m) { meta.kit = m[1]; continue; }

    m = t.match(/^@syscap\s+(\S+)/);
    if (m) { if (!meta.syscap.includes(m[1])) meta.syscap.push(m[1]); continue; }

    m = t.match(/^@permission\s+(.+)$/);
    if (m) {
      for (const p of m[1].split(/[,\s]+/)) {
        const clean = p.replace(/[\[\]]/g, '').trim();
        if (clean && !meta.permission.includes(clean)) meta.permission.push(clean);
      }
      continue;
    }

    m = t.match(/^@since\s+(\d+)/);
    if (m) { meta.since = Number(m[1]); continue; }

    m = t.match(/^@deprecated\s+since\s+(\d+)/);
    if (m) { meta.deprecated = Number(m[1]); continue; }

    m = t.match(/^@useinstead\s+(.+)$/);
    if (m) { meta.useinstead = m[1].trim(); continue; }

    // @throws { BusinessError } 7400103 - Session not config.
    m = t.match(/^@throws\s*\{\s*(\w+)\s*\}\s*(\d+)?\s*-?\s*(.*)$/);
    if (m) {
      meta.throws.push({
        type: m[1],
        code: m[2] ? Number(m[2]) : null,
        message: (m[3] ?? '').trim(),
      });
      continue;
    }

    m = t.match(/^@atomicservice(?:\s+\[since\s+(\d+)\])?/);
    if (m) { meta.atomicservice = m[1] ? Number(m[1]) : true; continue; }

    if (/^@systemapi\b/.test(t)) { meta.systemapi = true; }
  }
  return meta;
}

// ─────────────────────────────────────────────────────────────
// 声明提取
// ─────────────────────────────────────────────────────────────

/**
 * 从 .d.ts 里提取顶层导出符号。
 *
 * 只抓我们真正需要用来做映射的形态：
 *   function xxx(...): T;
 *   interface Xxx { ... }        （含成员方法）
 *   enum Xxx { A = 0, ... }
 *   class Xxx { ... }
 *   type Xxx = ...;
 *   const xxx: T;
 *
 * 刻意不写完整 TypeScript 解析器——那需要引 typescript 依赖，
 * 而交付物要求零外部依赖。用行级 + 花括号配平足够覆盖 SDK 的声明风格。
 */
export function extractSymbols(text, moduleName) {
  const lines = text.split(/\r?\n/);
  const symbols = [];

  // 顶层缩进 = 4 空格（在 `declare namespace xxx {` 内部）
  // 但有些模块直接用 `export default xxx`，没有 namespace 包裹。
  // 所以这里用"相对最浅的声明缩进"作为顶层缩进，动态判断。

  // 先扫一遍找出 namespace 层级
  let nsDepth = 0;
  const declRe = /^(\s*)(export\s+)?(declare\s+)?(function|interface|enum|class|type|const|let|var|namespace)\s+([A-Za-z_$][\w$]*)/;

  /** 花括号配平跟踪：进入 interface/enum/class 后，收集其成员 */
  const blocks = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const m = line.match(declRe);
    if (!m) continue;

    const indent = m[1].length;
    const kind = m[4];
    const name = m[5];
    if (kind === 'namespace') { nsDepth = indent; continue; }

    const doc = precedingJsdoc(lines, i);
    const meta = parseJsdoc(doc.doc);
    const declText = line.trim();

    const sym = {
      module: moduleName,
      name,
      kind,
      signature: declText.replace(/;\s*$/, ''),
      line: i + 1,
      since: meta.since,
      kit: meta.kit,
      syscap: meta.syscap,
      permission: meta.permission,
      deprecated: meta.deprecated,
      useinstead: meta.useinstead,
      throws: meta.throws,
      systemapi: meta.systemapi,
      description: meta.description,
    };

    // enum：收集成员与数值（闪光灯语义陷阱就在这里被发现）
    if (kind === 'enum') {
      const members = [];
      let depth = 0;
      let started = false;
      for (let j = i; j < Math.min(i + 400, lines.length); j += 1) {
        const l = lines[j];
        if (!started) { if (l.includes('{')) { started = true; depth = 1; } continue; }
        depth += (l.match(/\{/g) ?? []).length;
        depth -= (l.match(/\}/g) ?? []).length;
        // 成员形如 `        FLASH_MODE_CLOSE = 0,`
        const mm = l.match(/^\s*([A-Za-z_$][\w$]*)\s*=\s*(-?\d+|'[^']*'|"[^"]*")\s*,?\s*$/);
        if (mm) {
          const memberLine = j;
          const mdoc = precedingJsdoc(lines, memberLine);
          const mmeta = parseJsdoc(mdoc.doc);
          members.push({
            name: mm[1],
            value: /^['"]/.test(mm[2]) ? mm[2].slice(1, -1) : Number(mm[2]),
            description: mmeta.description,
          });
        }
        if (depth <= 0) break;
      }
      sym.members = members;
    }

    // interface / class：收集方法签名
    if (kind === 'interface' || kind === 'class') {
      const methods = [];
      let depth = 0;
      let started = false;
      for (let j = i; j < Math.min(i + 3000, lines.length); j += 1) {
        const l = lines[j];
        if (!started) { if (l.includes('{')) { started = true; depth = 1; } continue; }
        depth += (l.match(/\{/g) ?? []).length;
        depth -= (l.match(/\}/g) ?? []).length;
        // 方法形如 `        setFlashMode(flashMode: FlashMode): void;`
        const mm = l.match(/^\s{4,}([A-Za-z_$][\w$]*)\s*\(([^)]*)\)\s*:\s*([^;]+);/);
        if (mm && mm[1] !== 'constructor') {
          const mdoc = precedingJsdoc(lines, j);
          const mmeta = parseJsdoc(mdoc.doc);
          methods.push({
            name: mm[1],
            params: mm[2].trim(),
            returns: mm[3].trim(),
            since: mmeta.since,
            throws: mmeta.throws,
            permission: mmeta.permission,
            description: mmeta.description,
            line: j + 1,
          });
        }
        if (depth <= 0) break;
      }
      sym.methods = methods;
    }

    symbols.push(sym);
  }

  return symbols;
}

// ─────────────────────────────────────────────────────────────
// 中文语义桥种子（唯一非自动项）
// ─────────────────────────────────────────────────────────────

/**
 * ★ 中文语义桥：用户说"闪光灯"，SDK 里叫 `FlashMode`。
 * 中文 → 英文这一步只能靠人，本脚本只生成**骨架种子**。
 *
 * 实测依据（为什么必须人工）：
 *   · build-info.json 的 zh 字段在 SDK 里只有 54 个 key，且只是模块级一句描述
 *   · pid-enum-zh 里全是 syscap / ability / arkui 这类开发术语，没有业务词汇
 *   · .d.ts 注释全英文（含中文文件数 = 0）
 *
 * 后果很直接：用户说"我要做扫码"，SDK 里没有 scan 这个词的 API 模块；
 * 真正要用的是 @ohos.multimedia.camera + @ohos.multimedia.image + 一个三方库。
 *
 * **初版覆盖 6 个能力族约 120–200 条，人工约 2 人日。这是 W2 的固定投入。**
 */
const ZH_SEED = {
  '闪光灯': ['flash', 'torch', 'FlashMode'],
  '扫码': ['camera', 'barcode', 'scan'],
  '剪贴板': ['pasteboard'],
  '振动': ['vibrator'],
  '定位': ['geoLocationManager', 'geolocation', 'location'],
  '设备型号': ['deviceInfo', 'MODEL'],
  '设备信息': ['deviceInfo'],
  '存储': ['preferences', 'storage', 'dataStorage'],
  '文件': ['file', 'fs', 'fileIo'],
  '路径': ['file', 'fs', 'Context'],
  '网络': ['http', 'net', 'connection'],
  '相机': ['camera'],
  '拍照': ['camera', 'photo'],
  '录像': ['camera', 'video'],
  '音频': ['audio', 'media', 'avPlayer'],
  '视频': ['video', 'media', 'avPlayer'],
  '图片': ['image', 'photoAccessHelper'],
  '通知': ['notificationManager', 'notification'],
  '权限': ['abilityAccessCtrl', 'permission'],
  '蓝牙': ['bluetooth'],
  '电池': ['batteryInfo', 'batteryStats'],
  '屏幕': ['display', 'window'],
  '传感器': ['sensor', 'vibrator'],
  '包信息': ['bundleManager'],
  '应用信息': ['bundleManager', 'appManager'],
  '分布式': ['distributedKVStore', 'distributedDataObject'],
  '数据库': ['relationalStore', 'preferences'],
  '键盘': ['inputMethod'],
  '字体': ['font'],
  '主题': ['themeSystem'],
};

// ─────────────────────────────────────────────────────────────
// 主流程
// ─────────────────────────────────────────────────────────────

/** 在 SDK 根下定位 ets/api 目录（兼容不同布局） */
async function locateApiDirs(sdkRoot) {
  const candidates = [
    // 实测布局：<sdk>/default/openharmony/ets/api
    path.join(sdkRoot, 'default', 'openharmony', 'ets', 'api'),
    path.join(sdkRoot, 'default', 'openharmony', 'ets'),
    // 兜底：直接在 SDK 根下
    path.join(sdkRoot, 'ets', 'api'),
    path.join(sdkRoot, 'ets'),
    path.join(sdkRoot, 'api'),
  ];
  const found = [];
  for (const c of candidates) {
    if (await isDir(c)) {
      const hasDts = (await readdir(c)).some((f) => f.endsWith('.d.ts'));
      if (hasDts) found.push(c);
    }
  }
  // 也把 hms 侧纳入（HMS 能力）
  const hms = path.join(sdkRoot, 'default', 'hms', 'ets', 'api');
  if (await isDir(hms)) found.push(hms);
  return found;
}

/**
 * 把 SDK 元数据归一成可写进 manifest 的版本快照（P-69）。
 *
 * 两个文件的分工（本机实测）：
 *   · `<sdk>/<version>/sdk-pkg.json` 的 `data` 层 → 权威版本 + 市场名（HarmonyOS 26.0.0）
 *   · `<sdk>/<version>/openharmony/ets/oh-uni-package.json` → 旧版唯一来源（API 20 实测）
 *
 * `sdk-pkg.json` 优先：它的 displayName 是产品名，oh-uni 的只是分量名（Ets）。
 * 反例锁在 A10：只有 oh-uni 时不能返回 null，也不能把 `6.0.0.47` 直接当 API 版本。
 */
export function parseSdkIdentity(sdkPkgValue, uniPkgValue = null) {
  const sdkData = sdkPkgValue ? (sdkPkgValue.data ?? sdkPkgValue) : null;
  const uniData = uniPkgValue ?? null;
  const apiVersion = sdkData?.apiVersion ?? uniData?.apiVersion ?? null;
  const platformVersion = sdkData?.platformVersion ?? uniData?.platformVersion ?? null;
  if (apiVersion == null && platformVersion == null) return null;
  return {
    apiVersion: apiVersion == null ? null : String(apiVersion),
    platformVersion: platformVersion ?? null,
    // version 带构建号（26.0.0.105），只作溯源，不许直接塞 compatibleSdkVersion
    buildVersion: sdkData?.version ?? sdkData?.sdkVersion ?? uniData?.version ?? null,
    compatibleSdkVersion: formatSdkVersion(platformVersion, apiVersion),
    displayName: sdkData?.displayName ?? uniData?.displayName ?? null,
  };
}

/** 读本轮索引实际依据的 SDK 元数据；找不到就返回 null（manifest 里如实留空，不编造）。 */
async function readSdkIdentity(sdkRoot, apiDirs) {
  const sdkPkgCandidates = [path.join(sdkRoot, 'sdk-pkg.json'), path.join(sdkRoot, 'default', 'sdk-pkg.json')];
  for (const d of apiDirs) {
    // <version>/openharmony/ets/api → 上溯三级回到 <version>
    sdkPkgCandidates.push(path.join(d, '..', '..', '..', 'sdk-pkg.json'));
  }
  let sdkPkg = null;
  let sdkPkgPath = null;
  for (const c of [...new Set(sdkPkgCandidates)]) {
    if (!(await isFile(c))) continue;
    const r = await readJson(c);
    if (r.value) { sdkPkg = r.value; sdkPkgPath = c; break; }
  }

  let uniPkg = null;
  let uniPath = null;
  for (const d of apiDirs) {
    // apiDirs 命中 .../ets/api 时，oh-uni-package.json 在它的上一级；兜底也查本级
    for (const c of [path.join(path.dirname(d), 'oh-uni-package.json'), path.join(d, 'oh-uni-package.json')]) {
      if (!(await isFile(c))) continue;
      const r = await readJson(c);
      if (r.value) { uniPkg = r.value; uniPath = c; break; }
    }
    if (uniPkg) break;
  }

  const id = parseSdkIdentity(sdkPkg, uniPkg);
  if (!id) return null;
  const source = sdkPkgPath ?? uniPath;
  return { ...id, source: source ? path.relative(sdkRoot, source) : null };
}

async function mainFn() {
  // ── 自检 ──
  // 索引整个能力族映射的地基：4174 个 .d.ts 抽出来的符号就是"鸿蒙有没有这个能力"的唯一依据。
  // 抽取器一旦漏形态，下游只会看到"符号不存在"，于是一个真实存在的能力被判定为不支持。
  // 那种失败不报错，只是少了东西 —— 所以每条都要有"本不该被抽出来"或"必须被抽出来"的断言。
  if (process.argv.includes('--self-test')) {
    const results = [];
    const push = (id, desc, pass, got) => results.push({ assertion: id, desc, pass, got: String(got) });

    // A1 三种基本形态都要抽到
    {
      const src = [
        'declare namespace testNs {',
        '  function openSync(path: string): number;',
        '  interface FileIo { read(): void; }',
        '  enum Mode { A = 0 }',
        '}',
      ].join('\n');
      const s = extractSymbols(src, '@ohos.test');
      const kinds = s.map((x) => x.kind);
      push('A1', 'function / interface / enum 三种形态都要抽出',
        ['function', 'interface', 'enum'].every((k) => kinds.includes(k)), `${s.length} 个：${kinds.join(',')}`);
    }

    // A2 enum 成员与数值（含字符串值）—— 闪光灯语义陷阱就靠这个发现
    {
      const src = [
        'declare namespace testNs {',
        '  enum FlashMode {',
        '    FLASH_MODE_CLOSE = 0,',
        '    FLASH_MODE_OPEN = 1,',
        '    NAME = "flash"',
        '  }',
        '}',
      ].join('\n');
      const e = extractSymbols(src, '@ohos.test').find((x) => x.kind === 'enum');
      const ok = e && e.members.length === 3
        && e.members.find((m) => m.name === 'FLASH_MODE_CLOSE')?.value === 0
        && e.members.find((m) => m.name === 'NAME')?.value === 'flash';
      push('A2', 'enum 成员与数值（数字/字符串）都要抽到', Boolean(ok),
        e ? JSON.stringify(e.members) : '未抽到 enum');
    }

    // A3 jsdoc 关键标签
    {
      const doc = [
        '/**',
        ' * 打开文件。',
        ' * @since 9',
        ' * @permission ohos.permission.READ_IMAGEVIDEO',
        ' * @throws { BusinessError } 13900002 - No such file',
        ' * @syscap SystemCapability.FileManagement.File.FileIO',
        ' */',
      ].join('\n');
      const meta = parseJsdoc(doc);
      // @since 解析成数字（9）而非字符串，这里按语义比较，不锁类型
      const ok = String(meta.since) === '9'
        && meta.permission.length > 0
        && meta.throws.length > 0
        && meta.syscap.length > 0
        && meta.description.includes('打开文件');
      push('A3', 'jsdoc 的 @since/@permission/@throws/@syscap/描述都要解析', ok, JSON.stringify({
        since: meta.since, permission: meta.permission, throws: meta.throws, syscap: meta.syscap, desc: meta.description,
      }));
    }

    // A4 interface 方法要抽到，且 constructor 必须排除
    {
      const src = [
        'declare namespace testNs {',
        '  interface CameraManager {',
        '    constructor(a: number);',
        '    setFlashMode(mode: number): void;',
        '  }',
        '}',
      ].join('\n');
      const i = extractSymbols(src, '@ohos.test').find((x) => x.kind === 'interface');
      const names = i?.methods?.map((m) => m.name) ?? [];
      push('A4', 'interface 方法要抽到，constructor 必须排除',
        names.includes('setFlashMode') && !names.includes('constructor'), JSON.stringify(names));
    }

    // A5 namespace 声明本身不是符号（否则索引里会混进假符号）
    {
      const src = 'declare namespace testNs {\n  function f(): void;\n}';
      const s = extractSymbols(src, '@ohos.test');
      push('A5', 'namespace 声明本身不得被当成符号', !s.some((x) => x.kind === 'namespace'),
        JSON.stringify(s.map((x) => `${x.kind}:${x.name}`)));
    }

    // A6 注释里的声明不得被抽出来
    {
      const src = 'declare namespace testNs {\n  // function ghost(): void;\n  function real(): void;\n}';
      const s = extractSymbols(src, '@ohos.test');
      const names = s.map((x) => x.name);
      push('A6', '注释里的声明不得被当成符号', names.includes('real') && !names.includes('ghost'), JSON.stringify(names));
    }

    // A7 空输入不得抛异常
    {
      let ok = false;
      try { ok = Array.isArray(extractSymbols('', '@ohos.test')) && extractSymbols('', 'x').length === 0; } catch { ok = false; }
      push('A7', '空文本必须返回空数组而不是抛异常', ok, String(ok));
    }

    // A8 符号必须带来源行号（否则无法回溯到 .d.ts 原文）
    {
      const src = 'declare namespace testNs {\n  function f(): void;\n}';
      const s = extractSymbols(src, '@ohos.test');
      push('A8', '每个符号都要带可回溯的 line', s.length > 0 && s.every((x) => Number.isInteger(x.line) && x.line > 0),
        JSON.stringify(s.map((x) => `${x.name}@${x.line}`)));
    }

    // A9 sdk-pkg.json 的 data 层优先于 oh-uni（displayName 必须是产品名，不是分量名）
    {
      const id = parseSdkIdentity(
        { data: { apiVersion: '26', platformVersion: '26.0.0', version: '26.0.0.105', displayName: 'HarmonyOS 26.0.0' } },
        { apiVersion: '26', platformVersion: '26.0.0', displayName: 'Ets' },
      );
      push('A9', 'sdk-pkg.json 优先：API 26 的 compatibleSdkVersion 是纯点分形态，displayName 取产品名',
        id?.apiVersion === '26' && id?.compatibleSdkVersion === '26.0.0'
          && id?.displayName === 'HarmonyOS 26.0.0' && id?.buildVersion === '26.0.0.105',
        JSON.stringify(id));
    }

    // A10 反证：只有 oh-uni-package.json 的旧结构也必须识别，且 API 20 走括号形态
    {
      const id = parseSdkIdentity(null,
        { apiVersion: '20', platformVersion: '6.0.0', version: '6.0.0.47', displayName: 'Ets' });
      push('A10', '反证：无 sdk-pkg.json 时退回 oh-uni-package.json，API 20 → 6.0.0(20)',
        id?.apiVersion === '20' && id?.compatibleSdkVersion === '6.0.0(20)' && id?.buildVersion === '6.0.0.47',
        JSON.stringify(id));
    }

    const failed = results.filter((r) => !r.pass);
    await emit({
      schema: 'flutter-ohos-expert/api-index-selftest@1',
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

  // 统计模式：只报实测数字，不建索引
  const sdkRoot = args.sdk ? path.resolve(args.sdk) : null;

  await mainImpl(args);
}

async function mainImpl(args) {
  const sdkRoot = args.sdk ? path.resolve(args.sdk) : null;
  if (!sdkRoot) {
    await emit({
      schema: 'flutter-ohos-expert/api-index@1',
      ok: false,
      error: { code: 'MISSING_SDK', message: '需要 --sdk <SDK根>（即 $TOOL_HOME/sdk）' },
    }, { exitCode: 2 });
    return;
  }

  const apiDirs = await locateApiDirs(sdkRoot);
  const sdkIdentity = apiDirs.length ? await readSdkIdentity(sdkRoot, apiDirs) : null;
  if (!apiDirs.length) {
    await emit({
      schema: 'flutter-ohos-expert/api-index@1',
      ok: false,
      error: {
        code: 'API_DIR_NOT_FOUND',
        message: `在 ${sdkRoot} 下找不到含 .d.ts 的 api 目录`,
        tried: [
          '<sdk>/default/openharmony/ets/api',
          '<sdk>/default/openharmony/ets',
          '<sdk>/ets/api', '<sdk>/api',
        ],
      },
    }, { exitCode: 2 });
    return;
  }

  const outDir = args.out ? path.resolve(args.out) : path.join(process.cwd(), 'api-index');
  await ensureDir(outDir);

  const only = args.only ? String(args.only).split(',').map((s) => s.trim()).filter(Boolean) : null;

  // ── 逐文件解析 ──
  const byModule = {};
  const byCapability = {};
  const symbolsOut = [];
  const stats = {
    files: 0,
    symbols: 0,
    kits: new Set(),
    syscaps: new Set(),
    permissions: new Set(),
    withSince: 0,
    withThrows: 0,
    withDeprecated: 0,
    enums: 0,
    interfaces: 0,
  };

  for (const dir of apiDirs) {
    let files = [];
    try {
      files = (await readdir(dir)).filter((f) => f.endsWith('.d.ts'));
    } catch { continue; }

    for (const f of files) {
      const full = path.join(dir, f);
      // --only 过滤：按模块名匹配（如 camera / vibrator）
      if (only && !only.some((k) => f.toLowerCase().includes(k.toLowerCase()))) continue;

      const text = await readText(full);
      if (!text) continue;
      stats.files += 1;

      // 模块名：文件名去掉 @ohos. 前缀与 .d.ts 后缀
      const moduleName = f.replace(/\.d\.ts$/, '').replace(/^@(ohos|hms)\./, '');

      // 文件级元数据（@kit 通常在文件头）
      const headDoc = text.slice(0, 2000);
      const fileKit = (headDoc.match(/@kit\s+(\S+)/) ?? [])[1] ?? null;

      const syms = extractSymbols(text, moduleName);
      if (!syms.length) continue;

      const moduleSyscaps = new Set();
      const modulePermissions = new Set();
      let moduleSince = Infinity;

      for (const s of syms) {
        stats.symbols += 1;
        if (s.kind === 'enum') stats.enums += 1;
        if (s.kind === 'interface') stats.interfaces += 1;
        if (s.since != null) { stats.withSince += 1; moduleSince = Math.min(moduleSince, s.since); }
        if (s.throws?.length) stats.withThrows += 1;
        if (s.deprecated != null) stats.withDeprecated += 1;
        if (s.kit) stats.kits.add(s.kit);
        if (fileKit) stats.kits.add(fileKit);
        for (const sc of s.syscap ?? []) { stats.syscaps.add(sc); moduleSyscaps.add(sc); }
        for (const p of s.permission ?? []) { stats.permissions.add(p); modulePermissions.add(p); }

        symbolsOut.push({
          module: moduleName,
          name: s.name,
          kind: s.kind,
          signature: s.signature,
          since: s.since,
          kit: s.kit ?? fileKit,
          syscap: s.syscap ?? [],
          permission: s.permission ?? [],
          deprecated: s.deprecated,
          useinstead: s.useinstead,
          throws: s.throws ?? [],
          file: path.relative(sdkRoot, full),
          line: s.line,
          // 枚举成员必须保留数值 —— 闪光灯语义陷阱正是靠这个发现的
          ...(s.members ? { members: s.members } : {}),
          ...(s.methods ? { methods: s.methods } : {}),
        });
      }

      byModule[moduleName] = {
        module: moduleName,
        file: path.relative(sdkRoot, full),
        kit: fileKit,
        syscap: [...moduleSyscaps].sort(),
        permission: [...modulePermissions].sort(),
        since: Number.isFinite(moduleSince) ? moduleSince : null,
        symbolCount: syms.length,
        symbols: syms.map((s) => s.name),
      };

      for (const sc of moduleSyscaps) {
        if (!byCapability[sc]) byCapability[sc] = [];
        byCapability[sc].push(moduleName);
      }
    }
  }

  // ── 写四份索引 ──
  await writeJson(path.join(outDir, 'by-module.json'), {
    schema: 'flutter-ohos-expert/api-index/by-module@1',
    generatedAt: new Date().toISOString(),
    sdkRoot,
    moduleCount: Object.keys(byModule).length,
    modules: byModule,
  });

  // by-capability：syscap → 模块列表，并附"能力域"（syscap 去掉前缀的末段）
  const capOut = {};
  for (const [syscap, mods] of Object.entries(byCapability)) {
    const segs = syscap.split('.');
    capOut[syscap] = {
      syscap,
      // 例：SystemCapability.Multimedia.Camera.Core → Camera.Core
      domain: segs.slice(2).join('.') || syscap,
      modules: [...new Set(mods)].sort(),
    };
  }
  await writeJson(path.join(outDir, 'by-capability.json'), {
    schema: 'flutter-ohos-expert/api-index/by-capability@1',
    generatedAt: new Date().toISOString(),
    capabilityCount: Object.keys(capOut).length,
    capabilities: capOut,
  });

  // symbols.jsonl：一行一个符号
  {
    const fs = await import('node:fs/promises');
    const p = path.join(outDir, 'symbols.jsonl');
    const stream = symbolsOut.map((s) => JSON.stringify(s)).join('\n');
    await fs.writeFile(p, `${stream}\n`, 'utf8');
  }

  // names.zh.json：已存在则**不覆盖**（人工维护的资产不能被脚本冲掉）
  const zhPath = path.join(outDir, 'names.zh.json');
  const zhExists = await exists(zhPath);
  if (!zhExists) {
    await writeJson(zhPath, {
      schema: 'flutter-ohos-expert/api-index/names-zh@1',
      _maintained: '人工维护。本文件是唯一非自动项；脚本只在缺失时生成种子，已存在则绝不覆盖。',
      _why: [
        'SDK 的 .d.ts 注释全英文（含中文文件数 = 0）',
        'build-info.json 的 zh 字段只有 54 个 key，且只是模块级一句描述',
        'pid-enum-zh 里全是 syscap/ability/arkui 这类开发术语，没有业务词汇',
        '所以「闪光灯 → FlashMode」这一步只能靠人',
      ],
      seeds: ZH_SEED,
    });
  }

  const payload = {
    schema: 'flutter-ohos-expert/api-index@1',
    ok: true,
    generatedAt: new Date().toISOString(),
    sdkRoot,
    // 索引的版本依据（P-69）：只记可移植字段，不写机器绝对路径。
    // 缺失即为 null —— 下游 gen_bridge 会把它当作"来历不可核"告警。
    sdk: sdkIdentity,
    apiDirs: apiDirs.map((d) => path.relative(sdkRoot, d)),
    // manifest 始终写在 outDir 内部（path.join(outDir, '_index-manifest.json')），
    // 故相对自身 outDir === '.'，outputs 均为同级文件名 —— 不写绝对路径，保证可移植。
    outDir: '.',
    stats: {
      files: stats.files,
      symbols: stats.symbols,
      modules: Object.keys(byModule).length,
      capabilities: Object.keys(capOut).length,
      kits: [...stats.kits].sort(),
      kitCount: stats.kits.size,
      syscapCount: stats.syscaps.size,
      permissionCount: stats.permissions.size,
      enums: stats.enums,
      interfaces: stats.interfaces,
      withSince: stats.withSince,
      withThrows: stats.withThrows,
      withDeprecated: stats.withDeprecated,
    },
    outputs: {
      byModule: 'by-module.json',
      byCapability: 'by-capability.json',
      symbols: 'symbols.jsonl',
      namesZh: 'names.zh.json',
      namesZhGenerated: !zhExists,
    },
    // 检索三步法的说明随索引一起输出，让下游知道怎么用
    howToQuery: [
      '① 能力域定位：Android API 名 → by-capability.json 里的 syscap 候选',
      '② 模块内检索：syscap 对应的少数模块内查 symbols.jsonl 的 name',
      '③ 签名核对：取 signature / since / permission / throws 进生成模板',
      '⚠️ 不要一次全库 grep —— 那是 O(2397 文件)，三步收敛是 O(1 能力域 + 少数模块)',
    ],
  };

  await emit(payload, { outPath: path.join(outDir, '_index-manifest.json'), exitCode: 0 });
}

const isEntry = isCliEntry(import.meta.url);
if (isEntry) main('build_api_index', mainFn);