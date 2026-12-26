#!/usr/bin/env node
/**
 * capability_map_audit.mjs — 能力族映射的结构与覆盖审计。
 *
 * 存在的理由：`references/capability-map/*.yaml` 是「Flutter 能力 → 鸿蒙模块」的
 * 唯一人工知识库。文件存在不等于映射成立：缺 canonical、证据为空、alias 撞名、
 * 设计六族漏一个，都会让检索悄悄落到错误族里。本脚本把这些判据变成会红的断言。
 *
 * 用法：
 *   node capability_map_audit.mjs              # 审计默认目录
 *   node capability_map_audit.mjs --dir <path> # 审计指定目录
 *   node capability_map_audit.mjs --api-index <dir> # 用真实 SDK 索引校验 module/syscap/kit
 *   node capability_map_audit.mjs --self-test
 */

import path from 'node:path';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { emit, parseArgs, main, isCliEntry, readJson } from './shared/utils.mjs';
import { parseSimpleYaml } from './shared/simple-yaml.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const REQUIRED_SCHEMA = 'flutter-ohos-expert/capability-family@1';
export const CANONICAL_FAMILIES = ['storage', 'path', 'device', 'network', 'media', 'permission'];
export const EVIDENCE_KINDS = new Set(['code', 'doc-and-api-index', 'api-index', 'api-index-only']);
export const CONFIDENCE_LEVELS = new Set(['high', 'medium', 'low']);
/** 高置信度能力族下限：低于此值说明映射只是"查到了模块"，还不足以指导生成。 */
export const MIN_HIGH_CONFIDENCE = 8;

const FAMILY_RE = /^[a-z][a-z0-9]*(\.[a-z0-9][a-z0-9-]*)+$/;
const REQUIRED_SCHEMA_FIELDS = [
  'schema', 'family', 'canonical', 'aliases', 'flutter_packages',
  'flutter_need', 'ohos', 'evidence', 'confidence', 'gaps',
];

const nonEmptyString = (v) => typeof v === 'string' && v.trim().length > 0;
const stringArray = (v) => Array.isArray(v) && v.every(nonEmptyString);

/** 校验单个能力族文档。纯函数，负向用例直接喂坏输入。 */
export function validateFamilyDoc(doc, file = '<memory>') {
  const problems = [];
  const warns = [];
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { problems: [`${file}: 不是 YAML map`], warns };
  }
  if (doc.schema !== REQUIRED_SCHEMA) {
    problems.push(`${file}: schema 必须是 ${REQUIRED_SCHEMA}，实际 ${doc.schema ?? '(缺失)'}`);
  }
  if (!nonEmptyString(doc.family)) problems.push(`${file}: family 缺失`);
  else if (!FAMILY_RE.test(doc.family)) problems.push(`${file}: family=${doc.family} 不是点分小写 id`);

  if (!nonEmptyString(doc.canonical)) problems.push(`${file}: canonical 缺失`);
  else if (!CANONICAL_FAMILIES.includes(doc.canonical)) {
    problems.push(`${file}: canonical=${doc.canonical} 不在六族 ${CANONICAL_FAMILIES.join('/')} 内`);
  }

  if (!stringArray(doc.aliases) || doc.aliases.length === 0) {
    problems.push(`${file}: aliases 必须是非空字符串数组`);
  }
  if (!stringArray(doc.flutter_packages) || doc.flutter_packages.length === 0) {
    problems.push(`${file}: flutter_packages 必须是非空字符串数组`);
  }
  if (!nonEmptyString(doc.flutter_need)) problems.push(`${file}: flutter_need 缺失`);

  if (!Array.isArray(doc.ohos) || doc.ohos.length === 0) {
    problems.push(`${file}: ohos 必须是非空数组`);
  } else {
    doc.ohos.forEach((o, i) => {
      if (!nonEmptyString(o?.module)) problems.push(`${file}: ohos[${i}].module 缺失`);
      if (!nonEmptyString(o?.syscap)) problems.push(`${file}: ohos[${i}].syscap 不得为空（module=${o?.module ?? '?'}）`);
      if (!nonEmptyString(o?.note)) problems.push(`${file}: ohos[${i}].note 缺失`);
      if (o?.symbols != null && !(typeof o.symbols === 'number' && o.symbols > 0)) {
        problems.push(`${file}: ohos[${i}].symbols 必须是正数`);
      }
    });
  }

  if (!doc.evidence || typeof doc.evidence !== 'object' || Array.isArray(doc.evidence)) {
    problems.push(`${file}: evidence 缺失`);
  } else {
    if (!EVIDENCE_KINDS.has(doc.evidence.kind)) {
      problems.push(`${file}: evidence.kind=${doc.evidence.kind ?? '(缺失)'} 不是 ${[...EVIDENCE_KINDS].join('/')}`);
    }
    if (!stringArray(doc.evidence.detail) || doc.evidence.detail.length === 0) {
      problems.push(`${file}: evidence.detail 必须是非空字符串数组`);
    }
    // 真机证据块：只有"设备 + 探针 + 实际观测"三件套齐全才算 runtime 证据。
    // 否则一句 "runtime: ok" 就能把 confidence 抬到 high，验收时无法复核。
    if (doc.evidence.runtime != null) {
      const rt = doc.evidence.runtime;
      if (typeof rt !== 'object' || Array.isArray(rt)) {
        problems.push(`${file}: evidence.runtime 必须是对象`);
      } else {
        if (!nonEmptyString(rt.device)) problems.push(`${file}: evidence.runtime.device 缺失（必须写设备/API 版本）`);
        if (!nonEmptyString(rt.probe)) problems.push(`${file}: evidence.runtime.probe 缺失（必须写可复跑的探针路径）`);
        if (!stringArray(rt.observed) || rt.observed.length === 0) {
          problems.push(`${file}: evidence.runtime.observed 必须是非空字符串数组`);
        }
        if (rt.packages != null && !nonEmptyString(rt.packages)) {
          problems.push(`${file}: evidence.runtime.packages 不得为空（写了就必须写明包名与版本）`);
        }
      }
    }
  }

  if (!CONFIDENCE_LEVELS.has(doc.confidence)) {
    problems.push(`${file}: confidence=${doc.confidence ?? '(缺失)'} 不是 high/medium/low`);
  }
  // high 不能只靠"索引里查到了模块"：索引只能证明能力存在，不能证明用法正确。
  // 要么有适配包源码行号（code），要么有文档 + 索引两处独立证据（doc-and-api-index）。
  if (doc.confidence === 'high' && ['api-index', 'api-index-only'].includes(doc.evidence?.kind)) {
    problems.push(`${file}: confidence=high 不能只用 api-index-only / api-index 证据（最多 medium）`);
  }
  if (!Array.isArray(doc.gaps) || !doc.gaps.every(nonEmptyString)) {
    problems.push(`${file}: gaps 必须是字符串数组（没有缺口写 []，不能省略）`);
  }
  if (doc.confidence === 'low' && Array.isArray(doc.gaps) && doc.gaps.length === 0) {
    warns.push(`${file}: confidence=low 但没有写 gaps，下一步怎么核实不明确`);
  }
  return { problems, warns };
}

/** 跨文件唯一性：family / alias / flutter 包名都不许撞。 */
export function checkDuplicateRegistry(rows) {
  const problems = [];
  const seenFamily = new Map();
  const seenAlias = new Map();
  const seenPkg = new Map();
  for (const row of rows) {
    const { file, doc } = row;
    if (nonEmptyString(doc?.family)) {
      if (seenFamily.has(doc.family)) problems.push(`family 重复：${doc.family}（${seenFamily.get(doc.family)} / ${file}）`);
      else seenFamily.set(doc.family, file);
    }
    for (const a of Array.isArray(doc?.aliases) ? doc.aliases : []) {
      if (seenAlias.has(a)) problems.push(`alias 重复：${a}（${seenAlias.get(a)} / ${file}）`);
      else seenAlias.set(a, file);
    }
    for (const p of Array.isArray(doc?.flutter_packages) ? doc.flutter_packages : []) {
      if (seenPkg.has(p)) problems.push(`flutter_package 重复：${p}（${seenPkg.get(p)} / ${file}）`);
      else seenPkg.set(p, file);
    }
  }
  // alias 与 family 也不能撞：按 alias 检索必须只有一种落点。
  for (const [alias, file] of seenAlias) {
    if (seenFamily.has(alias) && seenFamily.get(alias) !== file) {
      problems.push(`alias ${alias}（${file}）与 family ${alias}（${seenFamily.get(alias)}）冲突`);
    }
  }
  return problems;
}

/** `_index.md` 必须列出全部 canonical 族、全部 YAML 文件，且计数/覆盖串一致。 */
export function checkIndexDoc(text, rows) {
  const problems = [];
  const warns = [];
  if (!nonEmptyString(text)) return { problems: ['_index.md 缺失或为空'], warns };
  for (const family of CANONICAL_FAMILIES) {
    if (!new RegExp(`\\|\\s*${family}\\s*\\|`).test(text.replace(/`/g, ''))) problems.push(`_index.md 未列出 canonical=${family}`);
  }
  for (const row of rows) {
    if (!text.includes('`' + row.file + '`')) problems.push(`_index.md 未列出文件 ${row.file}`);
  }
  const count = text.match(/共\s*(\d+)\s*个能力族文件/);
  if (!count) problems.push('_index.md 找不到「共 N 个能力族文件」');
  else if (Number(count[1]) !== rows.length) problems.push(`_index.md 文件数写 ${count[1]} / 实际 ${rows.length}`);
  const cov = text.match(/覆盖\s*(\d+)\/(\d+)\s*canonical family/);
  if (!cov) problems.push('_index.md 找不到「覆盖 N/M canonical family」');
  else {
    const covered = new Set(rows.map((r) => r.doc?.canonical).filter((c) => CANONICAL_FAMILIES.includes(c))).size;
    if (Number(cov[1]) !== covered || Number(cov[2]) !== CANONICAL_FAMILIES.length) {
      problems.push(`_index.md 覆盖写 ${cov[1]}/${cov[2]} / 实际 ${covered}/${CANONICAL_FAMILIES.length}`);
    }
  }
  return { problems, warns };
}

/** `_schema.md` 必须真的描述全部必填字段与六族，不能只放一句口号。 */
export function checkSchemaDoc(text) {
  const problems = [];
  if (!nonEmptyString(text)) return ['_schema.md 缺失或为空'];
  for (const field of REQUIRED_SCHEMA_FIELDS) {
    if (!new RegExp(`\\b${field}\\b`).test(text)) problems.push(`_schema.md 未描述字段 ${field}`);
  }
  for (const family of CANONICAL_FAMILIES) {
    if (!text.includes(family)) problems.push(`_schema.md 未提到 canonical=${family}`);
  }
  return problems;
}

/**
 * 质量分布：只报原始计数，不合成"主观总分"。
 * 为什么要它：六族覆盖 6/6 只能说明"每族都有文件"，不能说明"每族都有可信映射"。
 */
export function summarizeQuality(rows) {
  const byCanonical = {};
  const byEvidenceKind = {};
  const gapsTotal = rows.reduce((n, r) => n + (Array.isArray(r.doc?.gaps) ? r.doc.gaps.length : 0), 0);
  const detailTotal = rows.reduce((n, r) => n + (Array.isArray(r.doc?.evidence?.detail) ? r.doc.evidence.detail.length : 0), 0);
  const runtimeVerified = rows.filter((r) => Array.isArray(r.doc?.evidence?.runtime?.observed)
    && r.doc.evidence.runtime.observed.length > 0);
  for (const r of rows) {
    const c = r.doc?.canonical;
    if (CANONICAL_FAMILIES.includes(c)) byCanonical[c] = (byCanonical[c] ?? 0) + 1;
    const k = r.doc?.evidence?.kind;
    if (k) byEvidenceKind[k] = (byEvidenceKind[k] ?? 0) + 1;
  }
  const high = rows.filter((r) => r.doc?.confidence === 'high'
    && ['code', 'doc-and-api-index'].includes(r.doc?.evidence?.kind));
  const highCanonicals = new Set(high.map((r) => r.doc?.canonical));
  const canonicalWithoutHigh = CANONICAL_FAMILIES.filter((f) => !highCanonicals.has(f));
  const highWithThinEvidence = high
    .filter((r) => (Array.isArray(r.doc?.evidence?.detail) ? r.doc.evidence.detail.length : 0) < 2)
    .map((r) => r.file);
  return {
    byCanonical,
    byEvidenceKind,
    highConfidenceFamilies: high.length,
    highConfidenceShare: rows.length ? Number((high.length / rows.length).toFixed(3)) : 0,
    canonicalWithoutHigh,
    highWithThinEvidence,
    gapsTotal,
    detailTotal,
    runtimeVerifiedFamilies: runtimeVerified.length,
    runtimeVerifiedShare: rows.length ? Number((runtimeVerified.length / rows.length).toFixed(3)) : 0,
  };
}

/**
 * 用 `build_api_index.mjs` 的产物校验每条映射。
 *
 * 为什么必须做：`ohos.module` / `syscap` / `kit` 是手写的。手写就会把
 * `app.ability.common` 记成 `AbilityBase` 这种真实存在但归属错误的 syscap，
 * 而结构审计发现不了——只有拿 SDK 产出的 by-module/by-capability 对照才会红。
 *
 * @param {Array<{file:string, doc:object}>} rows
 * @param {{modules:object, capabilities:object}} index
 */
export function checkApiIndex(rows, index) {
  const problems = [];
  const warns = [];
  const modules = index?.modules;
  const capabilities = index?.capabilities;
  if (!modules || typeof modules !== 'object') return { problems: ['api-index 缺少 by-module.modules'], stats: { entries: 0, modules: 0, syscaps: 0 } };
  if (!capabilities || typeof capabilities !== 'object') return { problems: ['api-index 缺少 by-capability.capabilities'], stats: { entries: 0, modules: 0, syscaps: 0 } };

  let entries = 0;
  let moduleHits = 0;
  let syscapHits = 0;
  for (const row of rows) {
    const ohos = Array.isArray(row.doc?.ohos) ? row.doc.ohos : [];
    for (const o of ohos) {
      if (!nonEmptyString(o?.module) || !nonEmptyString(o?.syscap)) continue;
      entries += 1;
      const mod = modules[o.module];
      if (!mod) {
        problems.push(`${row.file}: module=${o.module} 不在 SDK 索引 by-module.json（syscap=${o.syscap}）`);
        continue;
      }
      moduleHits += 1;
      if (capabilities[o.syscap]) syscapHits += 1;
      else problems.push(`${row.file}: syscap=${o.syscap} 不在 SDK 索引 by-capability.json（module=${o.module}）`);

      const actual = Array.isArray(mod.syscap) ? mod.syscap : [];
      if (!actual.includes(o.syscap)) {
        problems.push(`${row.file}: module=${o.module} 实际 syscap=[${actual.join(', ')}]，不包含声明的 ${o.syscap}`);
      }
      if (nonEmptyString(o.kit) && !nonEmptyString(mod.kit)) {
        warns.push(`${row.file}: module=${o.module} 声明 kit=${o.kit}，SDK 索引未提供 kit，无法核实`);
      } else if (nonEmptyString(o.kit) && o.kit !== mod.kit) {
        problems.push(`${row.file}: module=${o.module} kit 声明 ${o.kit}，SDK 索引为 ${mod.kit}`);
      }
    }
  }
  return { problems, warns, stats: { entries, modules: moduleHits, syscaps: syscapHits } };
}

/** 质量下限单独成函数，便于负向单测直接喂一个低于下限的分布。 */
export function checkQualityFloor(quality) {
  const problems = [];
  if (!quality || typeof quality.highConfidenceFamilies !== 'number') {
    return ['quality 缺少 highConfidenceFamilies'];
  }
  if (quality.highConfidenceFamilies < MIN_HIGH_CONFIDENCE) {
    problems.push(`high 置信度能力族 ${quality.highConfidenceFamilies} 个，低于下限 ${MIN_HIGH_CONFIDENCE}`);
  }
  return problems;
}

/** 审计一个 capability-map 目录，输出结构化统计与逐族证据。 */
export async function auditCapabilityMap(dir, options = {}) {
  const problems = [];
  const warns = [];
  let files = [];
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith('.yaml') || f.endsWith('.yml')).sort();
  } catch (e) {
    return {
      ok: false,
      dir,
      stats: { files: 0, covered: 0, total: CANONICAL_FAMILIES.length },
      families: [],
      problems: [`目录不可读：${dir}（${e.message}）`],
      warns,
    };
  }
  const rows = [];
  for (const file of files) {
    const text = await readFile(path.join(dir, file), 'utf8');
    let doc = null;
    try { doc = parseSimpleYaml(text); } catch (e) {
      problems.push(`${file}: YAML 解析失败（${e.message}）`);
      continue;
    }
    const v = validateFamilyDoc(doc, file);
    problems.push(...v.problems);
    warns.push(...v.warns);
    rows.push({ file, doc, confidence: doc?.confidence ?? null });
  }
  problems.push(...checkDuplicateRegistry(rows));

  const coveredSet = new Set(rows.map((r) => r.doc?.canonical).filter((c) => CANONICAL_FAMILIES.includes(c)));
  const missing = CANONICAL_FAMILIES.filter((f) => !coveredSet.has(f));

  const [schemaText, indexText] = await Promise.all([
    readFile(path.join(dir, '_schema.md'), 'utf8').catch(() => ''),
    readFile(path.join(dir, '_index.md'), 'utf8').catch(() => ''),
  ]);
  problems.push(...checkSchemaDoc(schemaText));
  const idx = checkIndexDoc(indexText, rows);
  problems.push(...idx.problems);
  warns.push(...idx.warns);

  const syscaps = new Set();
  for (const r of rows) {
    for (const o of Array.isArray(r.doc?.ohos) ? r.doc.ohos : []) {
      if (nonEmptyString(o?.syscap)) syscaps.add(o.syscap);
    }
  }
  const apiIndexCheck = options.apiIndex
    ? checkApiIndex(rows, options.apiIndex)
    : { problems: [], stats: null };
  problems.push(...apiIndexCheck.problems);
  warns.push(...(apiIndexCheck.warns ?? []));
  if (!options.apiIndex) {
    warns.push('未提供 --api-index：module/syscap/kit 尚未与真实 SDK 索引对照（结构审计不能替代映射审计）');
  }

  const quality = summarizeQuality(rows);
  problems.push(...checkQualityFloor(quality));
  for (const c of quality.canonicalWithoutHigh) {
    warns.push(`canonical=${c} 还没有 high 置信度能力族（当前最高只到 medium）`);
  }
  if (quality.highWithThinEvidence.length) {
    warns.push(`high 置信度但证据少于 2 条：${quality.highWithThinEvidence.join(',')}`);
  }
  const stats = {
    files: rows.length,
    familyIds: rows.filter((r) => nonEmptyString(r.doc?.family)).length,
    canonicalFamilies: CANONICAL_FAMILIES.length,
    covered: coveredSet.size,
    missing,
    syscaps: syscaps.size,
    flutterPackages: new Set(rows.flatMap((r) => Array.isArray(r.doc?.flutter_packages) ? r.doc.flutter_packages : [])).size,
    byConfidence: ['high', 'medium', 'low'].reduce((acc, k) => {
      acc[k] = rows.filter((r) => r.doc?.confidence === k).length;
      return acc;
    }, {}),
    quality,
    apiIndex: apiIndexCheck.stats,
  };
  return {
    schema: 'flutter-ohos-expert/capability-map-audit@1',
    ok: problems.length === 0 && missing.length === 0,
    dir,
    stats,
    families: rows.map((r) => ({
      file: r.file,
      family: r.doc?.family ?? null,
      canonical: r.doc?.canonical ?? null,
      confidence: r.doc?.confidence ?? null,
      flutterPackages: r.doc?.flutter_packages ?? [],
      syscaps: (Array.isArray(r.doc?.ohos) ? r.doc.ohos : []).map((o) => o?.syscap).filter(nonEmptyString),
      evidenceKind: r.doc?.evidence?.kind ?? null,
      evidenceCount: Array.isArray(r.doc?.evidence?.detail) ? r.doc.evidence.detail.length : 0,
      gaps: Array.isArray(r.doc?.gaps) ? r.doc.gaps.length : null,
    })),
    index: {
      schemaListed: !checkSchemaDoc(schemaText).length,
      indexListed: !checkIndexDoc(indexText, rows).problems.length,
    },
    problems,
    warns,
    nextAction: problems.length === 0
      ? (missing.length === 0 ? '六族齐备，结构与索引一致' : `缺 canonical：${missing.join(',')}`)
      : '先修 problems：缺族 / 缺证据 / alias 撞名都会让检索落错族',
  };
}

const sampleDoc = () => ({
  schema: REQUIRED_SCHEMA,
  family: 'storage.preferences',
  canonical: 'storage',
  aliases: ['storage-preferences'],
  flutter_packages: ['shared_preferences'],
  flutter_need: 'key/value 持久化',
  ohos: [{ module: 'data.preferences', syscap: 'SystemCapability.DistributedDataManager.Preferences.Core', note: 'getPreferences' }],
  evidence: { kind: 'code', detail: ['plugin.ets:15 → import @ohos.data.preferences'] },
  confidence: 'high',
  gaps: [],
});

export function runSelfTest() {
  const results = [];
  const push = (assertion, desc, pass, got = '') => results.push({ assertion, desc, pass: Boolean(pass), got });

  const base = sampleDoc();
  const ok = validateFamilyDoc(base, 'good.yaml');
  push('CM1', '合法能力族文档零问题', ok.problems.length === 0, JSON.stringify(ok.problems));

  const noCanonical = { ...base }; delete noCanonical.canonical;
  push('CM2', '缺 canonical 必须拒绝', validateFamilyDoc(noCanonical).problems.some((p) => p.includes('canonical 缺失')));

  const badCanonical = { ...base, canonical: 'messaging' };
  push('CM3', '六族之外的 canonical 必须拒绝', validateFamilyDoc(badCanonical).problems.some((p) => p.includes('不在六族')));

  const dup = [
    { file: 'a.yaml', doc: { ...base, family: 'storage.a', aliases: ['same'] } },
    { file: 'b.yaml', doc: { ...base, family: 'storage.b', aliases: ['same'] } },
  ];
  push('CM4', '跨文件重复 alias 必须拒绝', checkDuplicateRegistry(dup).some((p) => p.includes('alias 重复')));

  const dupFamily = [
    { file: 'a.yaml', doc: { ...base, family: 'storage.same', aliases: ['a'] } },
    { file: 'b.yaml', doc: { ...base, family: 'storage.same', aliases: ['b'] } },
  ];
  push('CM5', '重复 family id 必须拒绝', checkDuplicateRegistry(dupFamily).some((p) => p.includes('family 重复')));

  const noEvidence = { ...base }; delete noEvidence.evidence;
  push('CM6', '缺 evidence 必须拒绝', validateFamilyDoc(noEvidence).problems.some((p) => p.includes('evidence 缺失')));

  const emptyDetail = { ...base, evidence: { kind: 'code', detail: [] } };
  push('CM7', 'evidence.detail 为空必须拒绝', validateFamilyDoc(emptyDetail).problems.some((p) => p.includes('非空字符串数组')));

  const noSyscap = { ...base, ohos: [{ module: 'data.preferences', syscap: '', note: 'x' }] };
  push('CM8', 'ohos.syscap 为空必须拒绝', validateFamilyDoc(noSyscap).problems.some((p) => p.includes('syscap 不得为空')));

  const badConf = { ...base, confidence: 'certain' };
  push('CM9', '非法 confidence 必须拒绝', validateFamilyDoc(badConf).problems.some((p) => p.includes('high/medium/low')));

  const rows = [base, { ...base, family: 'path.dirs', canonical: 'path', aliases: ['file-paths'], flutter_packages: ['path_provider'] }]
    .map((doc, i) => ({ file: `${i}.yaml`, doc }));
  push('CM10', '索引漏列 canonical 族必须判红',
    checkIndexDoc('共 2 个能力族文件，覆盖 2/6 canonical family\n| storage | x |', rows).problems.some((p) => p.includes('canonical=path')));

  push('CM11', '索引文件数与实际不符必须判红',
    checkIndexDoc('共 9 个能力族文件，覆盖 2/6 canonical family\n| storage | | path |', rows)
      .problems.some((p) => p.includes('文件数')));

  push('CM12', 'schema 文档漏字段必须判红',
    checkSchemaDoc('只有 canonical 和 storage，没有字段说明').some((p) => p.includes('field') || p.includes('字段')));

  const indexOnlyHigh = { ...base, confidence: 'high', evidence: { kind: 'api-index-only', detail: ['api-index/by-module.json: data.preferences'] } };
  push('CM13', 'high 置信度不得只靠 api-index-only（索引存在 ≠ 用法正确）',
    validateFamilyDoc(indexOnlyHigh).problems.some((p) => p.includes('api-index-only')),
    JSON.stringify(validateFamilyDoc(indexOnlyHigh).problems));

  const q = summarizeQuality([
    { file: 'a.yaml', doc: { ...base, canonical: 'storage', confidence: 'high' } },
    { file: 'b.yaml', doc: { ...base, canonical: 'path', confidence: 'medium', evidence: { kind: 'api-index-only', detail: ['x'] } } },
  ]);
  push('CM14', '质量分布应报出"没有 high 的 canonical"与证据偏薄的高置信族',
    q.canonicalWithoutHigh.includes('path') && q.highWithThinEvidence.includes('a.yaml'),
    JSON.stringify(q));

  const goodIndex = {
    modules: {
      'data.preferences': { kit: 'ArkData', syscap: ['SystemCapability.DistributedDataManager.Preferences.Core'] },
    },
    capabilities: { 'SystemCapability.DistributedDataManager.Preferences.Core': { modules: ['data.preferences'] } },
  };
  const goodRows = [{ file: 'a.yaml', doc: base }];
  const goodCheck = checkApiIndex(goodRows, goodIndex);
  push('CM15', 'module/syscap/kit 与 SDK 索引一致时必须零问题',
    goodCheck.problems.length === 0 && goodCheck.stats.entries === 1,
    JSON.stringify(goodCheck));

  const wrongSyscap = checkApiIndex([{
    file: 'a.yaml',
    doc: { ...base, ohos: [{ module: 'data.preferences', syscap: 'SystemCapability.Ability.AbilityBase', note: 'x' }] },
  }], goodIndex);
  push('CM16', 'module 存在但 syscap 归属不符必须拒绝',
    wrongSyscap.problems.some((p) => p.includes('不包含声明的')),
    JSON.stringify(wrongSyscap.problems));

  const wrongKit = checkApiIndex([{
    file: 'a.yaml',
    doc: { ...base, ohos: [{ module: 'data.preferences', kit: 'AbilityKit', syscap: 'SystemCapability.DistributedDataManager.Preferences.Core', note: 'x' }] },
  }], goodIndex);
  push('CM17', 'kit 声明与 SDK 索引不符必须拒绝',
    wrongKit.problems.some((p) => p.includes('kit 声明')),
    JSON.stringify(wrongKit.problems));

  const missingModule = checkApiIndex([{
    file: 'a.yaml',
    doc: { ...base, ohos: [{ module: 'data.notReal', syscap: 'SystemCapability.DistributedDataManager.Preferences.Core', note: 'x' }] },
  }], goodIndex);
  push('CM18', 'module 不在索引必须拒绝',
    missingModule.problems.some((p) => p.includes('不在 SDK 索引 by-module.json')),
    JSON.stringify(missingModule.problems));

  push('CM19', 'high 置信度低于下限 8 必须判红（负向）',
    checkQualityFloor({ highConfidenceFamilies: 7 }).some((p) => p.includes('低于下限'))
    && checkQualityFloor({ highConfidenceFamilies: 8 }).length === 0,
    JSON.stringify(checkQualityFloor({ highConfidenceFamilies: 7 })));

  const badRuntime = { ...base, evidence: { ...base.evidence, runtime: { device: 'API 26', probe: '/tmp/probe' } } };
  push('CM20', 'runtime 证据缺 observed 必须拒绝（不能只写设备名就冒充真机证据）',
    validateFamilyDoc(badRuntime).problems.some((p) => p.includes('runtime.observed')),
    JSON.stringify(validateFamilyDoc(badRuntime).problems));

  const qRuntime = summarizeQuality([
    { file: 'a.yaml', doc: { ...base, evidence: { ...base.evidence, runtime: { device: 'API 26', probe: '/p', observed: ['x=1'] } } } },
    { file: 'b.yaml', doc: { ...base, family: 'storage.b', evidence: { kind: 'code', detail: ['x'] } } },
  ]);
  push('CM21', '质量分布应单独报出真机运行时验证族数',
    qRuntime.runtimeVerifiedFamilies === 1 && qRuntime.runtimeVerifiedShare === 0.5,
    JSON.stringify(qRuntime));

  // CM22（issue #17）：合法 YAML 允许 `-` 后接多个空格；后续字段应以实际内容列为准。
  // 负向同时锁住旧的 `indent + 2`：内容从第 4 列开始时，第 2 列字段不得被误归属到该列表项。
  const wideList = parseSimpleYaml([
    'capabilities:',
    '-   name: camera',
    '    since: 20',
    '',
  ].join('\n'));
  const misalignedList = parseSimpleYaml([
    'capabilities:',
    '-   name: camera',
    '  since: 20',
    '',
  ].join('\n'));
  push('CM22', '列表项 `-` 后多空格时按实际内容列解析；错误缩进不得误归属',
    wideList.capabilities?.[0]?.name === 'camera'
    && wideList.capabilities?.[0]?.since === 20
    && misalignedList.capabilities?.[0]?.since === undefined,
    JSON.stringify({ wide: wideList.capabilities, misaligned: misalignedList.capabilities }));

  return {
    schema: 'flutter-ohos-expert/capability-map-audit@1/self-test',
    total: results.length,
    pass: results.filter((r) => r.pass).length,
    fail: results.filter((r) => !r.pass).length,
    failures: results.filter((r) => !r.pass).map((r) => `${r.assertion}:${r.desc}`),
    results,
  };
}

async function mainFn() {
  const args = parseArgs();
  if (args['self-test']) {
    const r = runSelfTest();
    await emit(r, { exitCode: r.fail === 0 ? 0 : 1 });
    return r.fail === 0 ? 0 : 1;
  }
  const dir = args.dir
    ? path.resolve(String(args.dir))
    : path.resolve(HERE, '..', 'references', 'capability-map');
  let apiIndex;
  if (args['api-index']) {
    const indexDir = path.resolve(String(args['api-index']));
    try {
      const [byModuleRes, byCapabilityRes] = await Promise.all([
        readJson(path.join(indexDir, 'by-module.json')),
        readJson(path.join(indexDir, 'by-capability.json')),
      ]);
      const byModule = byModuleRes?.value;
      const byCapability = byCapabilityRes?.value;
      if (!byModule || !byCapability) {
        throw new Error([byModuleRes?.error, byCapabilityRes?.error].filter(Boolean).join(' / ') || 'JSON 为空');
      }
      apiIndex = { modules: byModule.modules ?? {}, capabilities: byCapability.capabilities ?? {} };
    } catch (e) {
      await emit({
        schema: 'flutter-ohos-expert/capability-map-audit@1',
        ok: false,
        dir,
        problems: [`api-index 读取失败：${indexDir}（${e.message}）`],
        warns: [],
      }, { exitCode: 1 });
      return 1;
    }
  }
  const out = await auditCapabilityMap(dir, { apiIndex });
  await emit(out, { exitCode: out.ok ? 0 : 1 });
  return out.ok ? 0 : 1;
}

if (isCliEntry(import.meta.url)) {
  await main('capability_map_audit', mainFn);
}

export default { auditCapabilityMap, validateFamilyDoc, checkDuplicateRegistry, checkIndexDoc, checkSchemaDoc, checkApiIndex, checkQualityFloor };
