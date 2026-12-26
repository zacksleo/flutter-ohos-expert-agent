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
    permissionExpression: [],
    since: null,
    deprecated: null,
    useinstead: null,
    throws: [],
    atomicservice: null,
    systemapi: false,
    description: '',
  };
  if (!doc) return meta;

  // ★ 必须先剥掉 JSDoc 的外壳：单行 `/** Torch is on. */` 若只按行清洗，
  //   首行会保留 `/**` 前缀，被下面的 `/^\/\*\*/` 误当成"文档标记行"丢掉。
  //   多行文档剥壳后与逐行清洗的结果一致，不改变既有行号语义。
  const cleaned = String(doc).replace(/^\s*\/\*\*/, '').replace(/\*\/\s*$/, '');
  const lines = cleaned.split('\n');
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
      meta.permissionExpression.push(m[1].trim());
      for (const permission of m[1].match(/\b[A-Za-z][\w-]*(?:\.[\w-]+)+/g) ?? []) {
        if (!meta.permission.includes(permission)) meta.permission.push(permission);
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

/** 跳过字符串/模板字符串字面量，返回闭引号之后的位置；未闭合时返回 -1。 */
function skipStringLiteral(src, start) {
  const quote = src[start];
  for (let i = start + 1; i < src.length; i += 1) {
    if (src[i] === '\\') { i += 1; continue; }
    if (src[i] === quote) return i + 1;
  }
  return -1;
}

/** 跳过 // 或 /* *\/ 注释，返回注释之后的位置。 */
function skipComment(src, start) {
  if (src[start] !== '/') return start;
  if (src[start + 1] === '/') {
    const nl = src.indexOf('\n', start + 2);
    return nl < 0 ? src.length : nl;
  }
  if (src[start + 1] === '*') {
    const end = src.indexOf('*/', start + 2);
    return end < 0 ? src.length : end + 2;
  }
  return start;
}

/**
 * 从 open 位置的左括号找到配对右括号（跳过字符串与注释）。
 * 只配合同一种括号；用于方法参数、枚举块等局部扫描。
 */
export function matchingDelimiter(src, open, left = '(', right = ')') {
  if (src[open] !== left) return -1;
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const next = skipStringLiteral(src, i);
      if (next < 0) return -1;
      i = next - 1;
      continue;
    }
    if (ch === '/') {
      const next = skipComment(src, i);
      if (next !== i) { i = next - 1; continue; }
    }
    if (ch === left) depth += 1;
    else if (ch === right && !(right === '>' && src[i - 1] === '=')) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 去掉注释，但保留换行，便于用原始行号回溯枚举成员。 */
function stripCommentsPreserveLines(text) {
  let out = '';
  let i = 0;
  let quote = null;
  while (i < text.length) {
    const ch = text[i];
    if (quote) {
      out += ch;
      if (ch === '\\') { out += text[i + 1] ?? ''; i += 2; continue; }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; out += ch; i += 1; continue; }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** 按顶层分隔符切分（忽略字符串与所有括号内部的分隔符）。 */
function splitTopLevel(text, separator = ',') {
  const out = [];
  let start = 0;
  let round = 0;
  let square = 0;
  let curly = 0;
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '(') round += 1;
    else if (ch === ')') round -= 1;
    else if (ch === '[') square += 1;
    else if (ch === ']') square -= 1;
    else if (ch === '{') curly += 1;
    else if (ch === '}') curly -= 1;
    else if (ch === separator && round === 0 && square === 0 && curly === 0) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  if (start <= text.length) out.push(text.slice(start));
  return out;
}

/** 解码单/双引号字符串字面量；无法解码时返回 null。 */
function decodeStringLiteral(expr) {
  const src = String(expr ?? '').trim();
  if (src.length < 2 || !((src[0] === "'" && src.at(-1) === "'") || (src[0] === '"' && src.at(-1) === '"'))) {
    return null;
  }
  let out = '';
  for (let i = 1; i < src.length - 1; i += 1) {
    const ch = src[i];
    if (ch !== '\\') { out += ch; continue; }
    const next = src[++i];
    if (next === undefined) return null;
    const simple = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0' };
    if (Object.hasOwn(simple, next)) { out += simple[next]; continue; }
    if (next === 'x') {
      const hex = src.slice(i + 1, i + 3);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null;
      out += String.fromCharCode(Number.parseInt(hex, 16));
      i += 2;
      continue;
    }
    if (next === 'u') {
      const hex = src.slice(i + 1, i + 5);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
      out += String.fromCharCode(Number.parseInt(hex, 16));
      i += 4;
      continue;
    }
    out += next;
  }
  return out;
}

/** 受限枚举表达式求值器：只接受数字、括号、成员引用与位/算术运算，不执行任意代码。 */
function evaluateEnumExpression(expr, prior = new Map()) {
  const src = String(expr ?? '').trim();
  const tokens = [];
  for (let i = 0; i < src.length;) {
    if (/\s/.test(src[i])) { i += 1; continue; }
    const multi = ['>>>', '>>', '<<'].find((op) => src.startsWith(op, i));
    if (multi) { tokens.push({ type: 'op', value: multi }); i += multi.length; continue; }
    const ch = src[i];
    if ('()+-~*/%|&^'.includes(ch)) { tokens.push({ type: 'op', value: ch }); i += 1; continue; }
    if (/\d/.test(ch) || (ch === '.' && /\d/.test(src[i + 1] ?? ''))) {
      let end = i + 1;
      while (end < src.length && /[0-9A-Za-z_.]/.test(src[end])) end += 1;
      const raw = src.slice(i, end);
      const normalized = raw.replace(/_/g, '');
      const n = Number(normalized);
      if (!Number.isFinite(n)) return null;
      tokens.push({ type: 'number', value: n });
      i = end;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < src.length && /[A-Za-z0-9_$.[\]]/.test(src[end])) end += 1;
      tokens.push({ type: 'ident', value: src.slice(i, end) });
      i = end;
      continue;
    }
    return null;
  }

  let at = 0;
  const peek = (value) => tokens[at]?.type === 'op' && tokens[at].value === value;
  const take = (value) => {
    if (!peek(value)) return false;
    at += 1;
    return true;
  };
  let parseOr;
  const parsePrimary = () => {
    const token = tokens[at++];
    if (!token) return null;
    if (token.type === 'number') return token.value;
    if (token.type === 'ident') {
      const simple = token.value.split('.').at(-1);
      const value = prior.get(token.value) ?? prior.get(simple);
      return Number.isFinite(value) ? value : null;
    }
    if (token.type === 'op' && token.value === '(') {
      const value = parseOr();
      if (value === null || !take(')')) return null;
      return value;
    }
    return null;
  };
  const parseUnary = () => {
    if (take('+')) return parseUnary();
    if (take('-')) { const v = parseUnary(); return v === null ? null : -v; }
    if (take('~')) { const v = parseUnary(); return v === null ? null : ~v; }
    return parsePrimary();
  };
  const parseMul = () => {
    let value = parseUnary();
    while (value !== null && (peek('*') || peek('/') || peek('%'))) {
      const op = tokens[at++].value;
      const rhs = parseUnary();
      if (rhs === null || ((op === '/' || op === '%') && rhs === 0)) return null;
      if (op === '*') value *= rhs;
      else if (op === '/') value /= rhs;
      else value %= rhs;
    }
    return value;
  };
  const parseAdd = () => {
    let value = parseMul();
    while (value !== null && (peek('+') || peek('-'))) {
      const op = tokens[at++].value;
      const rhs = parseMul();
      if (rhs === null) return null;
      value = op === '+' ? value + rhs : value - rhs;
    }
    return value;
  };
  const parseShift = () => {
    let value = parseAdd();
    while (value !== null && (peek('<<') || peek('>>') || peek('>>>'))) {
      const op = tokens[at++].value;
      const rhs = parseAdd();
      if (rhs === null) return null;
      if (op === '<<') value <<= rhs;
      else if (op === '>>') value >>= rhs;
      else value >>>= rhs;
    }
    return value;
  };
  const parseAnd = () => {
    let value = parseShift();
    while (value !== null && peek('&')) { at += 1; const rhs = parseShift(); if (rhs === null) return null; value &= rhs; }
    return value;
  };
  const parseXor = () => {
    let value = parseAnd();
    while (value !== null && peek('^')) { at += 1; const rhs = parseAnd(); if (rhs === null) return null; value ^= rhs; }
    return value;
  };
  parseOr = () => {
    let value = parseXor();
    while (value !== null && peek('|')) { at += 1; const rhs = parseXor(); if (rhs === null) return null; value |= rhs; }
    return value;
  };
  const value = parseOr();
  return at === tokens.length && Number.isFinite(value) ? value : null;
}

/**
 * 解析 enum 块内容；无法求值的初始化式仍保留 expression，绝不丢成员。
 *
 * ★ 每个成员的 JSDoc 必须保留到 `description`：枚举成员的业务含义
 *   （如 FLASH_MODE_CLOSE / CLOSE 的差异）只存在于注释里，丢了注释，
 *   下游只能看到数字，等于把"语义可核"退化成"猜数字"。
 *   `stripCommentsPreserveLines` 保留换行，因此清理后的行号与原始块一一对应；
 *   先用清理文本定位声明行，再回到原始文本取 precedingJsdoc。
 */
function enumMembersFromBlock(block) {
  const clean = stripCommentsPreserveLines(block);
  const cleanLines = clean.split(/\r?\n/);
  const blockLines = block.split(/\r?\n/);
  const pieces = [];
  for (const commaPart of splitTopLevel(clean, ',')) {
    const trimmed = commaPart.trim();
    if (!trimmed) continue;
    // 兼容没有逗号的逐行声明；有逗号时一段通常只含一个成员。
    const lines = trimmed.split(/\r?\n/);
    const memberLike = lines.length > 1 && lines.every((l) => /^\s*[A-Za-z_$][\w$]*(?:\s*=.*)?\s*$/.test(l));
    if (memberLike) pieces.push(...lines.filter((l) => l.trim()));
    else pieces.push(trimmed);
  }
  const members = [];
  const prior = new Map();
  let searchLine = 0;
  for (const piece of pieces) {
    const m = /^([A-Za-z_$][\w$]*)\s*(?:=\s*([\s\S]*))?$/.exec(piece.trim());
    if (!m) continue;
    const name = m[1];
    const namePattern = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    let declLine = -1;
    for (let ln = searchLine; ln < cleanLines.length; ln += 1) {
      if (new RegExp(`^\\s*${namePattern}\\s*(?:=|$)`).test(cleanLines[ln])) { declLine = ln; break; }
    }
    if (declLine >= 0) searchLine = declLine + 1;
    const memberMeta = parseJsdoc(declLine >= 0 ? precedingJsdoc(blockLines, declLine).doc : '');
    const expression = m[2]?.trim() ?? null;
    let value = null;
    let valueKind = 'none';
    if (expression !== null) {
      const stringValue = decodeStringLiteral(expression);
      if (stringValue !== null) {
        value = stringValue;
        valueKind = 'string';
      } else {
        const numeric = evaluateEnumExpression(expression, prior);
        if (numeric !== null) {
          value = numeric;
          valueKind = 'number';
          prior.set(name, numeric);
        } else {
          valueKind = 'expression';
        }
      }
    }
    members.push({
      name,
      value,
      valueKind,
      ...(expression !== null ? { expression } : {}),
      description: memberMeta.description,
    });
  }
  return members;
}

/** 从接口/类成员行提取方法签名，参数与返回类型均按真实括号/分号边界截取。 */
function methodSignatureAt(window, { declaration = false } = {}) {
  const head = declaration
    ? /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?function\s+([A-Za-z_$][\w$]*)\s*/.exec(window)
    : /^\s*(?:(?:public|protected|private|abstract|static|readonly)\s+)*([A-Za-z_$][\w$]*)\s*\??\s*/.exec(window);
  if (!head) return null;
  const name = head[1];
  let open = head[0].length;
  if (window[open] === '<') {
    const close = matchingDelimiter(window, open, '<', '>');
    if (close < 0) return null;
    open = close + 1;
    while (/\s/.test(window[open] ?? '')) open += 1;
  }
  if (window[open] !== '(') return null;
  const close = matchingDelimiter(window, open, '(', ')');
  if (close < 0) return null;
  const after = window.slice(close + 1);
  const colon = /^\s*:\s*/.exec(after);
  if (!colon) return null;
  const returnStart = close + 1 + colon[0].length;
  let round = 0;
  let square = 0;
  let curly = 0;
  let quote = null;
  let semicolon = -1;
  for (let i = returnStart; i < window.length; i += 1) {
    const ch = window[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '(') round += 1;
    else if (ch === ')') round -= 1;
    else if (ch === '[') square += 1;
    else if (ch === ']') square -= 1;
    else if (ch === '{') curly += 1;
    else if (ch === '}') curly -= 1;
    else if (ch === ';' && round === 0 && square === 0 && curly === 0) { semicolon = i; break; }
  }
  if (semicolon < 0) return null;
  const params = window.slice(open + 1, close).trim();
  const returns = window.slice(returnStart, semicolon).trim();
  if (!returns) return null;
  const lineSpan = window.slice(0, semicolon + 1).split('\n').length;
  return { name, params, returns, lineSpan, signature: window.slice(0, semicolon).trim() };
}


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
  const declRe = /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(function|interface|enum|class|type|const|let|var|namespace)\s+([A-Za-z_$][\w$]*)/;
  const cleanLines = stripCommentsPreserveLines(text).split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = cleanLines[i];
    const m = line.match(declRe);
    if (!m) continue;

    const [, kind, name] = m;
    if (kind === 'namespace') continue;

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
      permissionExpression: meta.permissionExpression,
      deprecated: meta.deprecated,
      useinstead: meta.useinstead,
      throws: meta.throws,
      systemapi: meta.systemapi,
      description: meta.description,
    };

    if (kind === 'function') {
      const declaration = methodSignatureAt(cleanLines.slice(i).join('\n'), { declaration: true });
      if (declaration) sym.signature = declaration.signature;
    }

    // enum：收集成员与数值（闪光灯语义陷阱就在这里被发现）。
    // 使用括号配平而不是逐行简单正则，十六进制、位移与位运算表达式都不能漏。
    if (kind === 'enum') {
      const tail = lines.slice(i).join('\n');
      const open = tail.indexOf('{');
      const close = open >= 0 ? matchingDelimiter(tail, open, '{', '}') : -1;
      sym.members = close > open ? enumMembersFromBlock(tail.slice(open + 1, close)) : [];
    }

    // interface / class：收集方法签名
    if (kind === 'interface' || kind === 'class') {
      const methods = [];
      const tail = cleanLines.slice(i).join('\n');
      const afterName = m[0].length;
      let open = afterName;
      while (/\s/.test(tail[open] ?? '')) open += 1;
      if (tail[open] === '<') {
        const end = matchingDelimiter(tail, open, '<', '>');
        if (end >= 0) open = end + 1;
      }
      open = tail.indexOf('{', open);
      const close = matchingDelimiter(tail, open, '{', '}');
      if (close > open) {
        const firstLine = i + tail.slice(0, open + 1).split('\n').length - 1;
        const body = tail.slice(open + 1, close).split('\n');
        for (let j = 0; j < body.length; j += 1) {
          if (!body[j].trim()) continue;
          const mm = methodSignatureAt(body.slice(j).join('\n'));
          if (!mm) continue;
          if (mm.name !== 'constructor') {
            const lineIndex = firstLine + j;
            const mmeta = parseJsdoc(precedingJsdoc(lines, lineIndex).doc);
            methods.push({
              name: mm.name, params: mm.params, returns: mm.returns, signature: mm.signature,
              since: mmeta.since, throws: mmeta.throws, permission: mmeta.permission,
              permissionExpression: mmeta.permissionExpression, syscap: mmeta.syscap,
              description: mmeta.description, line: lineIndex + 1,
            });
          }
          j += mm.lineSpan - 1;
        }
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

    // A11 ★★ 正例：回调参数中的嵌套括号不得截断签名；紧邻的普通签名也必须保持正确
    {
      const src = [
        'declare namespace testNs {',
        '  interface Camera {',
        '    setCallback(cb: (err: Error, data: string) => void): void;',
        '    open(): Promise<void>;',
        '  }',
        '}',
      ].join('\n');
      const m = extractSymbols(src, '@ohos.test').find((x) => x.kind === 'interface')?.methods ?? [];
      const nested = m.find((x) => x.name === 'setCallback');
      const plain = m.find((x) => x.name === 'open');
      const ok = nested?.params === 'cb: (err: Error, data: string) => void'
        && nested?.returns === 'void'
        && plain?.params === '' && plain?.returns === 'Promise<void>';
      push('A11', '方法参数嵌套回调括号按配平提取，普通签名不回退', ok, JSON.stringify(m));
    }

    // A12 ★★ 正例：十六进制/位移/位运算求值；反例：不可求值与字符串表达式不得漏索引
    {
      const src = [
        'declare namespace testNs {',
        '  enum FlashMode {',
        '    FLASH_MODE_OFF = 0x00,',
        '    FLASH_MODE_ON = 0x01,',
        '    FLAG_READ = 1 << 0,',
        '    FLAG_WRITE = (1 << 1) | (1 << 3),',
        '    FLAG_MASK = FLAG_READ | FLAG_WRITE,',
        '    EXTERNAL = computeMode(),',
        '    LITERAL = "1 << 0"',
        '  }',
        '}',
      ].join('\n');
      const e = extractSymbols(src, '@ohos.test').find((x) => x.kind === 'enum');
      const byName = new Map((e?.members ?? []).map((m) => [m.name, m]));
      const ok = byName.size === 7
        && byName.get('FLASH_MODE_OFF')?.value === 0
        && byName.get('FLASH_MODE_ON')?.value === 1
        && byName.get('FLAG_READ')?.value === 1
        && byName.get('FLAG_WRITE')?.value === 10
        && byName.get('FLAG_MASK')?.value === 11
        && byName.get('EXTERNAL')?.value === null
        && byName.get('EXTERNAL')?.valueKind === 'expression'
        && byName.get('EXTERNAL')?.expression === 'computeMode()'
        && byName.get('LITERAL')?.value === '1 << 0'
        && byName.get('LITERAL')?.valueKind === 'string';
      push('A12', '枚举十六进制/位移/位运算可求值，未知表达式保留成员与原文', ok,
        JSON.stringify(e?.members ?? []));
    }

    // A13 ★★ 正例：枚举成员 JSDoc 必须保留为 description（成员含义只存在于注释里）
    {
      const src = [
        'declare namespace testNs {',
        '  enum TorchMode {',
        '    /**',
        '     * Torch is off.',
        '     * @since 11',
        '     */',
        '    TORCH_MODE_OFF = 0,',
        '    /** Torch is on. */',
        '    TORCH_MODE_ON = 1,',
        '    // 普通行注释不参与 description',
        '    TORCH_MODE_UNKNOWN = 2,',
        '  }',
        '}',
      ].join('\n');
      const e = extractSymbols(src, '@ohos.test').find((x) => x.kind === 'enum');
      const byName = new Map((e?.members ?? []).map((m) => [m.name, m]));
      const ok = byName.size === 3
        && byName.get('TORCH_MODE_OFF')?.description === 'Torch is off.'
        && byName.get('TORCH_MODE_ON')?.description === 'Torch is on.'
        && byName.get('TORCH_MODE_UNKNOWN')?.description === '';
      push('A13', '枚举成员 JSDoc 保留为 description（普通行注释不冒充文档）', ok,
        JSON.stringify(e?.members ?? []));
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
        for (const tag of [s, ...(s.methods ?? [])]) {
          for (const sc of tag.syscap) { stats.syscaps.add(sc); moduleSyscaps.add(sc); }
          for (const permission of tag.permission) { stats.permissions.add(permission); modulePermissions.add(permission); }
        }

        symbolsOut.push({
          module: moduleName,
          name: s.name,
          kind: s.kind,
          signature: s.signature,
          since: s.since,
          kit: s.kit ?? fileKit,
          syscap: s.syscap ?? [],
          permission: s.permission ?? [],
          permissionExpression: s.permissionExpression,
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