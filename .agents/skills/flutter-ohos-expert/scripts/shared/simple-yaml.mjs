/**
 * 极简 YAML 子集解析（map / list / 标量 / 注释）。
 *
 * 只服务本仓库的清单与能力族文件：不支持多行字符串、锚点、多行流式集合。
 * 单独放在 shared/ 是为了让 benchmark_audit 与 capability_map_audit 共用同一份实现，
 * 避免两边各抄一份后在缩进 / 注释处理上分叉。
 */

/**
 * 把 YAML 剥成 `{indent, text, line}` 的行序列。
 * 只处理行内注释（` #` 且在引号外）。
 */
export function tokenizeYaml(text) {
  const out = [];
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const trimmedEnd = raw.replace(/\s+$/, '');
    if (!trimmedEnd.trim()) continue;
    if (trimmedEnd.trimStart().startsWith('#')) continue;

    let inSingle = false;
    let inDouble = false;
    let cut = trimmedEnd.length;
    for (let k = 0; k < trimmedEnd.length; k += 1) {
      const ch = trimmedEnd[k];
      // 双引号字符串里的反斜杠转义下一个字符（issue #20）：
      // `"` 不能翻转引号状态，否则行尾注释会被误判为仍在引号内。
      if (inDouble && ch === '\\') {
        k += 1;
        continue;
      }
      if (ch === "'" && !inDouble) inSingle = !inSingle;
      else if (ch === '"' && !inSingle) inDouble = !inDouble;
      else if (ch === '#' && !inSingle && !inDouble && (k === 0 || /\s/.test(trimmedEnd[k - 1]))) {
        cut = k;
        break;
      }
    }
    const body = trimmedEnd.slice(0, cut).replace(/\s+$/, '');
    if (!body.trim()) continue;
    const indent = body.length - body.trimStart().length;
    out.push({ indent, text: body.trim(), line: i + 1 });
  }
  return out;
}

function splitFlow(text, separator) {
  const items = [];
  let start = 0;
  let depth = 0;
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quote === '"' && c === '\\') { i += 1; continue; }
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '[' || c === '{') depth += 1;
    else if (c === ']' || c === '}') depth -= 1;
    else if (c === separator && depth === 0) {
      items.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  items.push(text.slice(start).trim());
  return items;
}

/** 标量：引号 / bool / null / 数字 / 内联数组 / 裸字符串。 */
export function parseYamlScalar(raw) {
  const s = String(raw).trim();
  if (!s) return '';
  if (s.length >= 2 && ((s[0] === '"' && s.endsWith('"')) || (s[0] === "'" && s.endsWith("'")))) {
    return s.slice(1, -1);
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~') return null;
  if (/^-?\d+$/.test(s)) return Number(s);
  if (/^-?\d+\.\d+$/.test(s)) return Number(s);
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitFlow(inner, ',').filter(Boolean).map(parseYamlScalar);
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    return Object.fromEntries(splitFlow(s.slice(1, -1), ',').filter(Boolean).flatMap((entry) => {
      const [key, ...rest] = splitFlow(entry, ':');
      return rest.length ? [[parseYamlScalar(key), parseYamlScalar(rest.join(':'))]] : [];
    }));
  }
  return s;
}

const KV_RE = /^([A-Za-z_][\w.-]*|"[^"]+"|'[^']+')\s*:(?:\s+(.*))?$/;
const isYamlListToken = (t) => t.text === '-' || t.text.startsWith('- ');
// YAML 允许 block sequence 与父键同列（indentationless sequence）：`key:\n- item`。
const startsNestedNode = (t, parentIndent) => Boolean(t)
  && (t.indent > parentIndent || (t.indent === parentIndent && isYamlListToken(t)));

function parseYamlNode(tokens, state) {
  const t = tokens[state.i];
  if (!t) return null;
  if (isYamlListToken(t)) return parseYamlList(tokens, state, t.indent);
  return parseYamlMap(tokens, state, t.indent);
}

function parseYamlMap(tokens, state, indent) {
  const obj = Object.create(null);
  while (state.i < tokens.length) {
    const t = tokens[state.i];
    if (t.indent !== indent) break;
    if (isYamlListToken(t)) break;
    const m = t.text.match(KV_RE);
    if (!m) break;
    state.i += 1;
    const key = parseYamlScalar(m[1]);
    const rest = (m[2] ?? '').trim();
    if (rest) obj[key] = parseYamlScalar(rest);
    else {
      const next = tokens[state.i];
      obj[key] = startsNestedNode(next, indent) ? parseYamlNode(tokens, state) : null;
    }
  }
  return { ...obj };
}

function parseYamlList(tokens, state, indent) {
  const arr = [];
  while (state.i < tokens.length) {
    const t = tokens[state.i];
    if (t.indent !== indent) break;
    if (!isYamlListToken(t)) break;
    const rest = t.text.slice(1).trim();
    state.i += 1;
    if (!rest) {
      arr.push(parseYamlNode(tokens, state));
      continue;
    }
    const inlineKv = rest.match(KV_RE);
    if (inlineKv) {
      // `- key: v` 之后，同层字段的缩进 = `-` 之后**实际内容**的列位。
      // YAML 允许 `-` 后接多个空格（如 `-   name: camera`），不能写死 `indent + 2`。
      const itemIndent = indent + t.text.indexOf(rest);
      const item = Object.create(null);
      const key = parseYamlScalar(inlineKv[1]);
      const val = (inlineKv[2] ?? '').trim();
      if (val) item[key] = parseYamlScalar(val);
      else {
        const next = tokens[state.i];
        item[key] = startsNestedNode(next, itemIndent) ? parseYamlNode(tokens, state) : null;
      }
      while (state.i < tokens.length && tokens[state.i].indent === itemIndent) {
        const tk = tokens[state.i];
        const m = tk.text.match(KV_RE);
        if (!m) break;
        state.i += 1;
        const k2 = m[1];
        const v2 = (m[2] ?? '').trim();
        if (v2) item[k2] = parseYamlScalar(v2);
        else {
          const nx = tokens[state.i];
          item[k2] = startsNestedNode(nx, itemIndent) ? parseYamlNode(tokens, state) : null;
        }
      }
      arr.push({ ...item });
    } else {
      arr.push(parseYamlScalar(rest));
    }
  }
  return arr;
}

/** 解析整份文档；空文档返回 `{}`。 */
export function parseSimpleYaml(text) {
  const tokens = tokenizeYaml(text);
  if (!tokens.length) return {};
  return parseYamlNode(tokens, { i: 0 }) ?? {};
}
