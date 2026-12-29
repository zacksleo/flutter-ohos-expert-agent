#!/usr/bin/env node
/**
 * 阶段 4d：指标聚合 → 验收报告
 *
 * 这个脚本把前三个阶段产出的散落证据，折算成**课题原文那三条验收指标**，
 * 并且必须做到一件事：**第三方能重跑出同样的三个数字**。
 *
 * 所以设计上有一条硬规矩：
 *   报告里的每个数字都必须能追溯到**具体文件的具体字段**。
 *   追溯不到的数字不许出现在报告里 —— 宁可写"无法计算"。
 *   这是"不可自证的数字等于没测"的直接落地。
 *
 * 三个数字的口径（与 docs/design-proposal.md §一 一致，不可自行放宽）：
 *
 *   ① 编译成功率 = 成功走完全链的项目数 / 冻结清单项目数
 *      "全链"= pub get → build hap --release --no-tree-shake-icons → 产物签名 → hdc install → 冷启不崩
 *      任一步失败即该项目失败。**不接受"就差签名"这种口径**。
 *
 *   ② 功能完备度 = 加权平均（可达且无异常的功能点数 / 功能清单总数）
 *      "可达且无异常"必须同时满足：页面可达 + hilog 无致命命中。
 *      只有页面可达但日志有 MissingPluginException 的，算**未完成**。
 *
 *   ③ 人工修复数 = 非 agent 产出的文件变更数
 *      必须是 0。这个数字靠 git hash-object 快照对比得出，不能靠"我觉得没改"。
 *
 * ★ 为什么要把"证据来源"逐条写进报告：
 *   验收方拿到报告第一件事是问"这个 80% 怎么算的"。如果答不上来，
 *   报告等于零。所以每项都带 `source: {file, field}`。
 */

import path from 'node:path';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  isCliEntry,
  ARTIFACTS,
  emit,
  ensureDir,
  exists,
  isFile,
  parseArgs,
  readJson,
  readText,
  run,
  writeJson,
} from './shared/utils.mjs';
import { classifyAdmission } from './parse_errors.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * 读取一个 JSON 的某个字段，并同时记录来源。
 * 读不到时返回 null —— 调用方必须显式处理"没有证据"的情况。
 */
async function probe(dir, file, pick) {
  const p = path.join(dir, file);
  const r = await readJson(p);
  if (!r.value) return { value: null, source: { file: path.relative(dir, p), field: null }, missing: r.error };
  return { value: pick(r.value), source: { file: path.relative(dir, p), field: pick.toString().slice(0, 80) }, raw: r.value };
}

/**
 * 从 build.json / verification-report.json 判定单个项目是否"走完全链"。
 *
 * 为什么不用一个 ok 字段了事：
 *   build.json 的 ok 只代表"构建通了"，不代表装上去了、也不代表没崩。
 *   必须把五步都看一遍，否则编译成功率会被高估 —— 而高估是验收里最危险的事。
 */
/**
 * 产物清单的证据回退。
 *
 * build.mjs 支持 `--only S2b` 这类增量运行，此时写出的 build.json 只有那一个 check，
 * hapArtifacts 为空 —— 但完整构建留下的 build-artifacts.json 里仍有 signed 产物清单。
 * 把空清单当成"没有产物"会把一次成功的构建判成失败（假阴性）；
 * 而忽略 build.json 直接读 build-artifacts.json 又可能读到过期产物。
 * 所以：优先 build.json，为空才回退，并把证据来源写进 detail 供复核。
 */
export function resolveHapArtifacts(buildValue, artifactsValue) {
  const primary = Array.isArray(buildValue?.hapArtifacts) ? buildValue.hapArtifacts : [];
  if (primary.length > 0) return { artifacts: primary, source: 'build.json:hapArtifacts' };
  const fallback = Array.isArray(artifactsValue?.hapArtifacts) ? artifactsValue.hapArtifacts : [];
  if (fallback.length > 0) return { artifacts: fallback, source: 'build-artifacts.json:hapArtifacts' };
  return { artifacts: [], source: null };
}

function judgeProject({ build, verification, hapFallback = null }) {
  const steps = [];
  const add = (id, name, ok, detail) => steps.push({ id, name, ok, detail });

  // ① 构建
  add('C1', 'build hap 成功', build?.gate?.open === true, build?.gate?.reason ?? '没有 build.json');

  // ② 产物存在
  const { artifacts: haps, source: hapSource } = resolveHapArtifacts(build, hapFallback);
  add('C2', 'hap 产物存在', haps.length > 0,
    haps.length ? `${haps.length} 个：${haps.map((h) => h.rel).join('、')}（证据：${hapSource}）`
      : '无产物清单：build.json 与 build-artifacts.json 均无 hapArtifacts');

  // ③ 签名（有 signed hap 才算）
  const signed = haps.filter((h) => h.signed);
  add('C3', '产物已签名', signed.length > 0,
    signed.length ? `${signed.map((h) => h.rel).join('、')}（证据：${hapSource}）`
      : '只有未签名产物，装不上真机');

  // ④ 安装 + ⑤ 冷启：都在 verification 里
  if (!verification) {
    add('C4', '安装成功', null, '没有 verification-report.json');
    add('C5', '冷启不崩溃', null, '没有 verification-report.json');
  } else {
    const byId = Object.fromEntries((verification.checks ?? []).map((c) => [c.id, c]));
    add('C4', '安装成功', byId.V3?.status === 'pass', byId.V3?.detail ?? '无 V3');
    add('C5', '冷启不崩溃', byId.V5?.status === 'pass', byId.V5?.detail ?? '无 V5');
  }

  // 结论：全部 true 才算成功。null（无证据）**不算通过**，这是关键
  const allPass = steps.every((s) => s.ok === true);
  const failed = steps.filter((s) => s.ok !== true);
  return {
    complete: allPass,
    steps,
    failed: failed.map((f) => `${f.id}:${f.name}(${f.ok === null ? '无证据' : '失败'})`),
  };
}

/** 断言状态与已核实的能力结果分别记录。 */
export function summarizeFeatureCapabilities(features, { verified = true } = {}) {
  const counts = { original: 0, degraded: 0, unsupported: 0, unclassified: 0, unconfirmed: 0 };
  const assertions = (Array.isArray(features) ? features : []).map((feature) => {
    // uitest 逐项记录步骤和日志。应用内探针把 assert 写在 detail，旧版 app 只有整轮 V6。
    const steps = Array.isArray(feature.steps) ? feature.steps : null;
    const hasEvidence = verified === true && (feature.logClean === true
      || (!steps && feature.logClean === undefined));
    // 旧归档没有 expectKeys，由逐项复核补足。新探针明确记录空数组时不能认定能力可用。
    const validConditions = feature.expectKeys === undefined
      || (Array.isArray(feature.expectKeys) && feature.expectKeys.length > 0);
    const asserted = steps
      ? steps.some((step) => typeof step === 'string' && /^assert:\s*\S/.test(step))
      : /(?:^|[|;]\s*)assert(?:;|:[a-zA-Z])/.test(feature.detail ?? '');
    const metadata = feature.capability;
    const declared = typeof metadata?.name === 'string' && metadata.name.trim()
      && typeof metadata?.behavior === 'string' && metadata.behavior.trim();
    let outcome = 'unconfirmed';
    if (hasEvidence && feature.status === 'PASS') {
      if (!declared || !['original', 'degraded'].includes(metadata.mode)) outcome = 'unclassified';
      else if (asserted && validConditions) outcome = metadata.mode;
    } else if (hasEvidence && feature.status === 'UNSUPPORTED') {
      outcome = 'unsupported';
    }
    counts[outcome] += 1;
    return {
      id: feature.id, name: feature.name, assertionStatus: feature.status, outcome,
      capability: declared ? metadata.name : null,
      executedBehavior: outcome === 'original' ? metadata.behavior : null,
      degradedBehavior: outcome === 'degraded' ? metadata.behavior : null,
      expectKeys: feature.expectKeys,
      evidence: steps?.length ? [...steps, feature.detail === 'ok' ? null : feature.detail].filter(Boolean).join('\n')
        : feature.detail ?? feature.reason ?? null,
    };
  });
  return { counts, assertions };
}

/** 功能完备度：从 verification 的逐条 API 结果折算。 */
export function judgeFeatures(verification, manifest) {
  // 没有功能清单就无法算完备度 —— 返回 null 而不是 100%，避免"没测=满分"
  const rawTotal = manifest?.features?.length ?? manifest?.total ?? null;
  if (!rawTotal) return { total: null, reached: null, ratio: null, note: '没有功能清单（features.json），无法计算完备度' };

  // ★ 分母只放**真正执行过**的用例。
  //   SKIP 表示"没查/查不了"，把它算进分母等于用硬件差异给迁移质量扣分；
  //   但也不能假装它通过了 —— 所以单独统计并如实写出。
  //
  //   UNSUPPORTED 与 SKIP 的区别必须保留：
  //     UNSUPPORTED = 查过了，确认能力不存在，且插件/桥接**显式声明**了不支持
  //     SKIP        = 压根没查（前置依赖没就绪）
  //   前者是"有结论的结论"，计入分母；后者没有结论，剔出分母。
  const featuresArr = Array.isArray(manifest?.features) ? manifest.features : null;
  const skipped = featuresArr ? featuresArr.filter((f) => f.status === 'SKIP').length : 0;
  const unsupported = featuresArr ? featuresArr.filter((f) => f.status === 'UNSUPPORTED').length : 0;
  const failed = featuresArr ? featuresArr.filter((f) => f.status === 'FAIL').length : 0;
  const total = rawTotal - skipped;

  // 外部 uitest 没有 probe 字段。应用内探针写出 probe 时，缺失或非布尔 ok 无法证明执行成功。
  if (manifest.probe !== undefined && typeof manifest.probe?.ok !== 'boolean') {
    return { total, reached: null, ratio: null, skipped, unsupported, failed, verified: false,
      note: '功能探针缺少有效的 probe.ok 结果，无法确认本轮断言' };
  }
  const byId = Object.fromEntries((verification?.checks ?? []).map((c) => [c.id, c]));
  const treeOk = byId.V7?.status === 'pass';
  const logOk = byId.V6?.status === 'pass';

  const probeOk = manifest?.probe?.ok !== false;
  const verified = treeOk && logOk && probeOk;
  const reached = !verified ? 0 : (() => {
    if (featuresArr) {
      // 有逐条结果就用逐条的（探针页模式）。SKIP 既不算达成也不算未达成，已从分母剔除。
      return featuresArr.filter((f) => f.status === 'PASS' && f.logClean !== false && f.logClean !== null).length;
    }
    // 只有整体结论时，退化为"日志干净则按可达算"
    return total;
  })();

  const parts = [];
  if (!treeOk) parts.push('控件树不可达（白屏）');
  if (!logOk) parts.push(byId.V6?.status === 'fail'
    ? 'V6 日志检查失败，功能点按未完成计'
    : '缺少 V6 日志通过证据，功能点按未完成计');
  if (!probeOk) parts.push('功能探针执行失败，功能点按未完成计');
  if (unsupported) parts.push(`${unsupported} 项能力缺失（已显式声明不支持，非缺陷）`);
  if (failed) parts.push(`${failed} 项失败（缺陷）`);
  if (skipped) parts.push(`${skipped} 项 SKIP 未计入分母`);

  return {
    total,
    reached,
    skipped,
    unsupported,
    failed,
    verified,
    ratio: total ? Number((reached / total).toFixed(4)) : null,
    note: parts.length ? parts.join('；') : '按 API 清单折算，全部可判定',
  };
}

/**
 * 清单形态判别：probe（探针结果，逐条带 status）/ expectation（期望清单，只有 expect）/ none。
 *
 * 为什么不能按文件名判：两者都叫 features.json，内容结构也像 —— 都长 features[]。
 * 唯一可靠的区分是"有没有 status"。判错方向的两个后果都很严重：
 *   期望清单当结果 → 完备度恒 0%（看起来像迁移全失败）；
 *   结果清单当期望 → 口径反了，可能把失败算成待测。
 */
export function manifestKind(manifest) {
  const arr = manifest?.features;
  if (!Array.isArray(arr) || arr.length === 0) return 'none';
  return arr.some((f) => typeof f.status === 'string') ? 'probe' : 'expectation';
}

/**
 * 审计对象校验：git 的 toplevel 必须就是工程目录本身。
 *
 * 实测事故：工程目录被外层仓库 gitignore 时，`git -C <工程> status` 会向上取到
 * 外层仓库 —— 外层干净时给 0（什么都没审计到却报 0 处），外层有改动时给出
 * 与工程无关的文件（报 3 处）。两种都是假数，所以必须先验 toplevel。
 */
export function isOwnRepo(toplevel, projectDir) {
  if (!toplevel) return false;
  try {
    return path.resolve(toplevel) === path.resolve(projectDir);
  } catch {
    return false;
  }
}

/**
 * 审计作用域：工程目录到底能不能被审计，以及按哪个子树审计。
 *
 * `isOwnRepo` 只回答"是不是独立仓库"，回答不了另一半现实：**工程目录常常是
 * 上游 monorepo 的一个子包**（实测 l3_smoothapp：工程在 `packages/smooth_app`，
 * 仓库根在上一级）。这种情况以前一律判 null，导致该项目的 manualEdits 永远
 * 缺数字 —— 而它其实完全可审计，只是必须把 git 命令**限定到子树**。
 *
 * 三种结果，边界必须收紧：
 *   · own-repo      toplevel 就是工程目录 —— 沿用原口径（整仓库即工程）。
 *   · scoped-repo   工程目录在仓库内，且子树在索引里有已跟踪文件 —— 限定 -- <prefix> 审计。
 *   · none          其余全部拒绝。**尤其**"父仓库内但子树零跟踪文件"这一种：
 *                   被外层 .gitignore 的目录同样会返回外层 toplevel，此时 status
 *                   给出的全是外层仓库的改动（实测事故），必须继续判 null。
 *
 * 纯函数：trackedInSubtree 由调用方用 `git ls-files -- .` 实测后传入，
 * 这样"能不能审计"这件事可以在自检里用构造数据逐条否定。
 */
export function auditScope({ toplevel, projectDir, trackedInSubtree }) {
  if (!toplevel) return { scope: 'none', reason: 'not-a-git-repo', prefix: null };
  let same = false;
  try {
    same = path.resolve(toplevel) === path.resolve(projectDir);
  } catch {
    same = false;
  }
  if (same) return { scope: 'own-repo', reason: 'toplevel==projectDir', prefix: '' };
  const n = Number.isFinite(trackedInSubtree) ? trackedInSubtree : 0;
  if (n > 0) {
    const prefix = path.relative(path.resolve(toplevel), path.resolve(projectDir)).replace(/\\/g, '/');
    // prefix 为空或逃出仓库（'..'）都不成立：空表示同一个目录，已被上面拦下；
    // '..' 表示两条路径不在同一棵树里，隔离审计无从谈起。
    if (prefix && !prefix.startsWith('..')) {
      return { scope: 'scoped-repo', reason: `工程目录是仓库内 ${prefix} 子目录，审计限定在该子树`, prefix };
    }
  }
  return { scope: 'none', reason: 'in-repo-but-untracked', prefix: null };
}

/**
 * 工具生成物判定（纯函数，供自检与主流程共用）。
 *
 * 只收"人或迁移者不会手写"的路径，宁窄勿宽：
 *   · .metadata / generated_plugin_registrant / generated_plugins.cmake 由 flutter create / pub get 改写
 *   · lib/l10n/gen 由 flutter gen-l10n 生成
 *   · lock 文件、构建目录、oh_modules 由 pub/ohpm/build 改写
 *
 * analysis_options.yaml **不在**这里：它可能被脚手架生成，也可能被人手动加规则。
 * 把它一概忽略会把真实人工改动放走，因此只有 provenance 明确登记时才归因给工具。
 */
export function isGeneratedArtifact(file) {
  const f = String(file ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
  const patterns = [
    /(^|\/)oh_modules\//,
    /(^|\/)build\//,
    /(^|\/)\.dart_tool\//,
    /(^|\/)\.flutter-ohos\//,
    // ★ ephemeral：flutter 每次启动会重写这层（例如 flutter_native_integration.env），
    //   人不会手写。实测 l1_patterns 的 ios/Flutter/ephemeral/flutter_native_integration.env
    //   被算成 1 处人工修复，导致 manualEdits=3 而非 0。
    /(^|\/)(android|ios|macos|linux|windows)\/Flutter\/ephemeral\//,
    /(^|\/)pubspec\.lock$/,
    /(^|\/)oh-package-lock\.json5$/,
    /(^|\/)\.metadata$/,
    /(^|\/)lib\/l10n\/gen\//,
    /(^|\/)generated_plugin_registrant\.[A-Za-z0-9]+$/,
    /(^|\/)generated_plugins\.cmake$/,
    /(^|\/)\.flutter-plugins(-dependencies)?$/,
    /(^|\/)GeneratedPluginRegistrant\.[A-Za-z0-9]+$/,
  ];
  return patterns.some((re) => re.test(f));
}

/**
 * 合并两处 provenance 的写盘路径：工程内 `.flutter-ohos/` 与结果目录归档。
 *
 * 实测事故：patch_ohos 把 provenance 写在 `<project>/.flutter-ohos/provenance.json`，
 * 而 eval_report 只读 `<results>/<id>/provenance.json`；run_pipeline 又是在 eval
 * **之后**才复制归档。结果 eval 永远看不到工具写盘记录，把 T0 注入的 pubspec.yaml
 * 也算成人工修复。两处都读、按相对路径去重，才不会让证据链断在最后一步。
 */
export function mergeProvenanceMap(projectDir, values) {
  const out = new Map();
  for (const v of values ?? []) {
    for (const entry of v?.written ?? []) {
      const raw = typeof entry === 'string' ? entry : entry?.path;
      if (!raw) continue;
      let f = String(raw).replace(/\\/g, '/').replace(/^\.\//, '');
      if (path.isAbsolute(f)) f = path.relative(projectDir, f).replace(/\\/g, '/');
      if (!f || f.startsWith('..')) continue;
      if (!out.has(f)) out.set(f, []);
      out.get(f).push(typeof entry === 'string' ? { path: entry } : entry);
    }
  }
  return out;
}

export function mergeProvenancePaths(projectDir, values) {
  return new Set(mergeProvenanceMap(projectDir, values).keys());
}

/** 从 unified=0 diff 里抽新增/删除行（纯函数，供自检）。 */
export function diffChangedLines(diffText) {
  const added = [];
  const removed = [];
  for (const line of String(diffText ?? '').split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) added.push(line.slice(1));
    else if (line.startsWith('-')) removed.push(line.slice(1));
  }
  return { added, removed };
}

/**
 * flutter pub get 会在 analysis_options.yaml 里自动追加平台目录 exclude
 * （实测输出：Upgrading analysis_options.yaml to exclude build and platform directories）。
 *
 * 这不是人工修复，但也不能把整个文件忽略 —— 人可能同时加了 linter 规则。
 * 所以只在 diff **恰好只有平台目录 exclude 的新增行、且没有删除行**时才归因给工具。
 */
const PUBGET_EXCLUDE_LINE = /^\s*-\s*["']?(build|android|ios|web|windows|macos|linux)\/\*\*["']?\s*$/;
// 文件原本没有 analyzer 段时，pub get 会连 "analyzer:" / "exclude:" 两行一起加
const PUBGET_STRUCT_LINE = /^\s*(analyzer:|exclude:)\s*$/;

export function isPubGetExcludeOnlyDiff(diffText) {
  const { added, removed } = diffChangedLines(diffText);
  return removed.length === 0 && added.length > 0
    && added.every((l) => PUBGET_EXCLUDE_LINE.test(l) || PUBGET_STRUCT_LINE.test(l));
}

/**
 * 文件级归属：provenance 说"工具写过这个文件"还不够 —— 工具只插入 7 行 T0 依赖，
 * 人又在同一文件里手改了 2 处时，整文件归给工具会把人工修复吞掉（实测发生过）。
 *
 * 三种证据，从严到宽：
 *   ① entry.sha256：当前文件哈希必须等于工具写完时的哈希；
 *   ② entry.allowedAdds / allowedReplacements：git diff 的每一行都必须能对应到
 *      工具登记的纯新增行或“旧值→新值”替换；任何未登记的删除/新增仍判人工；
 *   ③ 只有路径（旧 provenance）：沿用文件级归因，但在 detail 里标 legacy。
 */
async function attributedByProvenance(projectDir, file, entries) {
  const list = Array.isArray(entries) ? entries : [];
  if (!list.length) return { attributed: false, reason: 'no-provenance' };
  let legacy = false;
  // 同一文件可能被多个工具写过（patch_ohos 注入 T0 依赖、e2e_probe 注入
  // integration_test）。每个写盘方只登记自己的行，因此必须取**并集**再核对，
  // 逐个 entry 单独比对会把另一方合法的行判成人工改动。
  const allow = new Set();
  const replacements = [];
  let hasLineEvidence = false;
  for (const e of list) {
    if (typeof e.sha256 === 'string' && e.sha256) {
      const content = await fs.promises.readFile(path.join(projectDir, file)).catch(() => null);
      const got = content == null ? null : createHash('sha256').update(content).digest('hex');
      if (got && got === e.sha256) return { attributed: true, reason: 'sha256' };
      continue;
    }
    if (Array.isArray(e.allowedAdds) && e.allowedAdds.length) {
      hasLineEvidence = true;
      for (const x of e.allowedAdds) allow.add(String(x).trimEnd());
    }
    if (Array.isArray(e.allowedReplacements) && e.allowedReplacements.length) {
      hasLineEvidence = true;
      for (const r of e.allowedReplacements) {
        if (r && typeof r.from === 'string' && typeof r.to === 'string') {
          replacements.push({ from: r.from.trimEnd(), to: r.to.trimEnd() });
        }
      }
    }
    if (!Array.isArray(e.allowedAdds) && !Array.isArray(e.allowedReplacements)) legacy = true;
  }
  if (hasLineEvidence) {
    const d = await run('git', ['-C', projectDir, 'diff', '--unified=0', '--no-color', '--', file], { timeoutMs: 30_000 });
    if (d.ok) {
      const { added, removed } = diffChangedLines(d.stdout);
      const addedOk = added.every((x) => {
        const v = String(x).trimEnd();
        return allow.has(v) || replacements.some((r) => r.to === v);
      });
      const removedOk = removed.every((x) => {
        const v = String(x).trimEnd();
        return replacements.some((r) => r.from === v);
      });
      return addedOk && removedOk
        ? { attributed: true, reason: 'allowed-line-edits' }
        : { attributed: false, reason: 'unattributed-hunks' };
    }
  }
  return { attributed: legacy, reason: legacy ? 'legacy-path-only' : 'unmatched' };
}

/**
 * 人工修复数：git 快照对比。
 *
 * 判定"是不是 agent 产出的变更"靠 .flutter-ohos/provenance.json —— 由各阶段脚本写盘时追加。
 * 没有 provenance 记录的变更 = 人工修复。这个判定是**偏保守**的：
 * 宁可把 agent 的变更误判成人工，也不能把人工的变更算成 agent 的。
 */
async function countManualEdits(projectDir, outDir) {
  // ★ 两处都读：写盘方在工程内 `.flutter-ohos/` 记录，run_pipeline 归档到结果目录。
  //   只读结果目录时，eval 阶段还没发生复制 → 永远读不到 → 工具改动全算人工。
  const provFiles = [
    path.join(projectDir, '.flutter-ohos', 'provenance.json'),
    path.join(outDir, 'provenance.json'),
  ];
  const provValues = [];
  for (const p of provFiles) {
    const r = await readJson(p);
    if (r.value) provValues.push(r.value);
  }
  const known = mergeProvenanceMap(projectDir, provValues);
  const hasProv = provValues.length > 0;

  // ★ 必须先确认审计对象是"工程自己的仓库"，否则这个数字毫无意义。
  //   实测事故：工程目录 `benchmarks/_cache/l1_ollama` 被外层仓库 gitignore，
  //   `git -C <工程> status` 会**向上找到外层仓库**并返回外层仓库的改动，
  //   于是"人工修复 3 处"里出现的是 build.mjs / run_pipeline.mjs / results 目录 ——
  //   全是本仓库自己的文件，与迁移工程无关。反过来，外层仓库干净时会得到 0，
  //   那又是另一种假象：什么都没审计到，却报 0 处。
  //   两种错都不可接受，因此必须要么是独立仓库，要么是仓库内**已跟踪**的子树，
  //   其余一律返回 null。
  const top = await run('git', ['-C', projectDir, 'rev-parse', '--show-toplevel'], { timeoutMs: 30_000 });
  const toplevel = top.ok ? top.stdout.trim() : null;

  // 子树跟踪数：只在"toplevel 不是工程目录"时才需要问，避免独立仓库多跑一次 git。
  let trackedInSubtree = 0;
  if (toplevel && !isOwnRepo(toplevel, projectDir)) {
    const ls = await run('git', ['-C', projectDir, '-c', 'core.quotepath=off', 'ls-files', '-z', '--', '.'], { timeoutMs: 60_000 });
    trackedInSubtree = ls.ok ? ls.stdout.split('\0').filter(Boolean).length : 0;
  }

  const scope = auditScope({ toplevel, projectDir, trackedInSubtree });
  const relTop = toplevel ? (path.relative(process.cwd(), toplevel) || '.') : null;
  if (scope.scope === 'none') {
    return {
      count: null,
      tracked: false,
      scope: scope.scope,
      toplevel: relTop,
      note: !toplevel
        ? '不是 git 仓库或 git 不可用，无法审计人工修复（不判 0）'
        : scope.reason === 'in-repo-but-untracked'
          ? `工程目录位于仓库 ${relTop} 内，但该子树没有任何已跟踪文件（多半被外层 .gitignore 排除）—— `
            + 'git status 只会回外层仓库的改动，不能当作本工程的人工修复数；不判 0'
          : `工程目录不是独立 git 仓库（git 顶层是 ${relTop}）—— 不判 0`,
    };
  }

  // ★ 必须 --untracked-files=all：默认 git 会把整个未跟踪目录折叠成 `?? integration_test/`，
  //   与 provenance 登记的具体文件（integration_test/flutter_ohos_e2e_test.dart）对不上，
  //   结果 e2e_probe 生成的测试文件被误算成 1 处人工修复。逐文件列出后才能按 sha256 归因。
  // ★ scoped-repo 必须带 `-- .`：不带 pathspec 会把兄弟子包、仓库根的文件一起算进来。
  const pathspec = scope.scope === 'scoped-repo' ? ['--', '.'] : [];
  const gitCheck = await run(
    'git',
    ['-C', projectDir, '-c', 'core.quotepath=off', 'status', '--porcelain', '--untracked-files=all', ...pathspec],
    { timeoutMs: 60_000 },
  );
  if (!gitCheck.ok) {
    return {
      count: null,
      scope: scope.scope,
      note: 'git status 执行失败，无法审计人工修复（不判 0）',
      tracked: false,
    };
  }

  // porcelain 的路径**永远相对仓库根**（与 cwd 无关），因此子树审计要剥掉 prefix。
  // 剥不掉的一律丢弃并计数：那说明 pathspec 没生效，计入就是外层噪音。
  const prefix = scope.prefix ?? '';
  const stripPrefix = (p) => {
    if (!prefix) return p;
    if (p === prefix) return '';
    return p.startsWith(`${prefix}/`) ? p.slice(prefix.length + 1) : null;
  };
  let outsideScope = 0;
  const changed = [];
  for (const line of gitCheck.stdout.split('\n')) {
    let body = line.slice(3).trim();
    if (!body) continue;
    // `R  old -> new`：只关心新路径 —— 旧路径已不在工作树里，判不出人改没改。
    const arrow = body.lastIndexOf(' -> ');
    if (arrow >= 0) body = body.slice(arrow + 4);
    // 带空格/非 ASCII 的路径会被引号包起来（quotepath=off 已关掉 \ooo 转义，引号仍在）。
    if (body.length >= 2 && body.startsWith('"') && body.endsWith('"')) body = body.slice(1, -1);
    const rel = stripPrefix(body);
    if (rel) changed.push(rel);
    else outsideScope += 1;
  }

  // ★ 生成物必须排除，否则「人工修复数」被工具噪音污染：
  //   flutter pub get 改 pubspec.lock、ohpm install 改 oh-package-lock.json5 与
  //   oh_modules 下的符号链接、构建改 build/ —— 这些每次跑管线都会变，人却没动过一行。
  //   实测：不排除时该指标报 6 处，全部是生成物；排除后只剩真正手写的测试脚手架。
  //   规则只收"人不会手写"的路径，宁窄勿宽 —— 放宽会把真实人工改动也放走。
  const isGenerated = isGeneratedArtifact;

  const attributed = [];
  const manual = [];
  let pubGetAnalysis = false;
  for (const f of changed) {
    if (isGenerated(f) || f.startsWith('ohos/')) { attributed.push(f); continue; }
    // flutter pub get 的平台目录 exclude 是工具自动改的，按行判定后再归因，
    // 避免"工具改了文件"被算成人改（实测：l1_ollama 因此多报 1 处）。
    if (f === 'analysis_options.yaml') {
      const d = await run('git', ['-C', projectDir, 'diff', '--unified=0', '--no-color', '--', 'analysis_options.yaml'], { timeoutMs: 30_000 });
      if (d.ok && isPubGetExcludeOnlyDiff(d.stdout)) { attributed.push(f); pubGetAnalysis = true; continue; }
      // diff 里还有别的内容 → 落到 provenance/人工判定，不在这里放行
    }
    const a = await attributedByProvenance(projectDir, f, known.get(f));
    if (a.attributed) attributed.push(f);
    else manual.push(f);
  }
  const untrackedByAgent = attributed;

  return {
    count: manual.length,
    tracked: true,
    scope: scope.scope,
    scopePrefix: prefix || null,
    toplevel: relTop,
    totalChanged: changed.length,
    attributedToAgent: untrackedByAgent.length,
    ignoredGenerated: changed.filter(isGenerated).length,
    outsideScopeIgnored: outsideScope,
    manualFiles: manual.slice(0, 30),
    pubGetAnalysisExcludeAttributed: pubGetAnalysis,
    note: (hasProv
      ? `provenance.json 记录 ${known.size} 个 agent 写盘路径；`
        + `已排除 ${changed.filter(isGenerated).length} 个工具生成物；`
        + '有 allowedAdds/sha256 的按行/哈希核验，未记录或核验不符的改动判为人工修复'
      : '没有 provenance.json —— 所有改动都按人工修复计（不能因为缺少记录就免检）')
      + (scope.scope === 'scoped-repo'
        ? `；审计范围限定在仓库子树 ${prefix}（逐条 git 命令带 -- .），`
          + `子树外的 ${outsideScope} 条改动未计入`
        : ''),
  };
}

/**
 * 汇总 blockers —— 结论的唯一来源。
 *
 * 抽成纯函数是为了能被 `--self-test` 直接喂构造数据。
 * 上一版这段逻辑内联在 mainFn 里，零断言，于是出过一次真缺陷：
 * 只看 features.ratio 与 manualEdits，不看 gates，导致 deviceGate=false 却 accept。
 * 「闸门关了但结论说通过」这种自相矛盾，只有构造数据才测得到。
 */
function buildBlockers({ project, gates, features, manual, triageStats, manifest, verification }) {
  const blockers = [];
  if (manifest?.probe?.ok === false) blockers.push('功能探针执行失败（features.json 的 probe.ok=false）');
  if (project.failed.length) blockers.push(`链路未走完：${project.failed.join('、')}`);

  // ★ 闸门关闭必须进 blocker。
  //   闸门是各阶段自己的判据（skips 也算关），比顶层百分比更接近事实。
  if (gates.buildGate === false) blockers.push('构建闸门（Gate4 build）未通过');
  if (gates.deviceGate === false) {
    const bad = (verification?.checks ?? [])
      .filter((c) => c.status === 'fail' && c.critical !== false)
      .map((c) => `${c.id} ${c.title ?? ''}`.trim());
    blockers.push(`设备闸门（Gate4 device）未通过${bad.length ? `：${bad.join('、')}` : '（原因未标注）'}`);
  }

  // ★ 逐条 API 失败必须单列。百分比只说明"差多少"，失败清单才回答"哪个功能坏了"。
  //   独立价值：即使完备度 > 80% 阈值，只要有一项 FAIL 就是缺陷，不能靠平均分掩盖。
  if (features.failed > 0) {
    const names = (manifest?.features ?? [])
      .filter((f) => f.status === 'FAIL')
      .map((f) => `${f.plugin ?? '?'}.${f.api ?? f.name}`);
    blockers.push(`${features.failed} 个 API 失败：${names.join('、')}`);
  }

  if (features.ratio != null && features.ratio < 0.8) blockers.push(`功能完备度 ${(features.ratio * 100).toFixed(1)}% < 80%`);
  // 完备度算不出来时不能默默放行 —— 三项指标缺一项就不是"可交付"。
  if (features.ratio == null) {
    blockers.push(features.wrongManifest
      ? '功能完备度：--manifest 指向的是期望清单（无 status），不是探针结果 —— 拒绝折算，不判通过'
      : '功能完备度无法计算（缺探针结果 features.json）—— 不判通过');
  }
  if (manual.count != null && manual.count > 0) blockers.push(`人工修复 ${manual.count} 处（要求 0）`);
  if (manual.count === null) blockers.push('人工修复数无法计算（非 git 仓库）—— 不判通过');
  if (triageStats?.undetermined > 0) blockers.push(`判型有 ${triageStats.undetermined} 个未判定`);
  return blockers;
}

/**
 * 自检专用：建一个临时 git 仓库（含一个已提交的 pubspec.yaml）。
 * 用来验证 countManualEdits / attributedByProvenance 依赖的真实 git 行为
 * （--untracked-files=all、未跟踪目录、sha256 与 allowedAdds 并集）。
 * 调用方用完必须 `fs.rmSync(dir, { recursive: true, force: true })`。
 */
async function createSelftestRepo() {
  // realpath 化：git rev-parse --show-toplevel 返回真实路径，避免 /tmp 符号链接导致 isOwnRepo 误判。
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'foh-eval-')));
  const git = (a) => run('git', ['-C', dir, ...a], { timeoutMs: 30_000 });
  await git(['init', '-q']);
  await git(['config', 'user.email', 'selftest@example.invalid']);
  await git(['config', 'user.name', 'selftest']);
  await git(['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(dir, 'pubspec.yaml'), 'name: selftest\ndependencies:\n  flutter:\n    sdk: flutter\n');
  await git(['add', 'pubspec.yaml']);
  await git(['commit', '-q', '-m', 'base']);
  return dir;
}

async function mainFn() {
  // ── 自检 ──
  // 这里每条都是"本应被拒绝"的构造输入，断言必须触发。
  // 重点覆盖两类假通过：① 百分比满分但闸门已关；② 缺证据被当成通过。
  if (process.argv.includes('--self-test')) {
    const results = [];
    const push = (id, desc, pass, got) => results.push({ assertion: id, desc, pass, got: String(got) });

    const buildOk = {
      gate: { open: true, reason: '五步全链通过' },
      hapArtifacts: [{ rel: 'entry-default-signed.hap', signed: true }],
    };
    const verOk = {
      gate: { open: true },
      checks: [
        { id: 'V3', status: 'pass', detail: 'install 成功' },
        { id: 'V5', status: 'pass', detail: '冷启无崩溃' },
        { id: 'V6', status: 'pass', detail: 'hilog 无致命命中' },
        { id: 'V7', status: 'pass', detail: '控件树可达' },
      ],
    };
    const man2 = { features: [{ plugin: 'p', api: 'a', status: 'PASS' }, { plugin: 'p', api: 'b', status: 'PASS' }] };

    // E1 闸门关闭 + 完备度 100% + 人工 0 → 仍必须 reject
    {
      const ver = { ...verOk, gate: { open: false }, checks: [
        ...verOk.checks, { id: 'V9', status: 'fail', title: 'API 覆盖' }] };
      const project = judgeProject({ build: buildOk, verification: ver });
      const features = judgeFeatures(ver, man2);
      const gates = { buildGate: true, deviceGate: false, completeChain: project.complete };
      const blockers = buildBlockers({ project, gates, features, manual: { count: 0 }, triageStats: null, manifest: man2, verification: ver });
      const pass = features.ratio === 1 && blockers.some((b) => b.includes('设备闸门'));
      push('E1', '闸门关闭但完备度满分 → 必须 reject 并点名设备闸门', pass,
        `ratio=${features.ratio} blockers=${JSON.stringify(blockers)}`);
    }

    // E2 单项 FAIL 即使比例 ≥80% 也必须列名（不能被平均分掩盖）
    {
      const feats = Array.from({ length: 10 }, (_, i) => ({
        plugin: 'pkg', api: `m${i}`, status: i === 0 ? 'FAIL' : 'PASS',
      }));
      const features = judgeFeatures(verOk, { features: feats });
      const blockers = buildBlockers({
        project: judgeProject({ build: buildOk, verification: verOk }),
        gates: { buildGate: true, deviceGate: true, completeChain: true },
        features, manual: { count: 0 }, triageStats: null, manifest: { features: feats }, verification: verOk,
      });
      const pass = features.ratio >= 0.8 && blockers.some((b) => b.includes('1 个 API 失败') && b.includes('pkg.m0'));
      push('E2', '完备度 90% ≥ 阈值，但 1 项 FAIL 必须单列并点名', pass,
        `ratio=${features.ratio} blockers=${JSON.stringify(blockers)}`);
    }

    // E3 只有未签名产物 → 五步链不成立（C3 失败）
    {
      const b = { gate: { open: true }, hapArtifacts: [{ rel: 'entry-default-unsigned.hap', signed: false }] };
      const project = judgeProject({ build: b, verification: verOk });
      const pass = project.complete === false && project.failed.some((f) => f.startsWith('C3'));
      push('E3', '产物未签名不得算走完全链', pass, `complete=${project.complete} failed=${JSON.stringify(project.failed)}`);
    }

    // E4 无 verification-report → C4/C5 必须为 null（无证据），不得算通过
    {
      const project = judgeProject({ build: buildOk, verification: null });
      const unknown = project.steps.filter((s) => s.ok === null).length;
      const pass = project.complete === false && unknown === 2;
      push('E4', '缺设备验证证据时 C4/C5 必须是「无证据」而非通过', pass,
        `complete=${project.complete} unknown=${unknown}`);
    }

    // E5 无 build.json → C1/C2 不得默认通过
    {
      const project = judgeProject({ build: null, verification: null });
      const c12 = project.steps.filter((s) => ['C1', 'C2'].includes(s.id));
      const pass = project.complete === false && c12.every((s) => s.ok === false);
      push('E5', '没有 build.json 时 C1/C2 必须判失败', pass,
        `complete=${project.complete} c12=${JSON.stringify(c12.map((s) => s.ok))}`);
    }

    // E6 无功能清单 → 完备度必须是 null（"无法计算"），不能给 100%
    {
      const f = judgeFeatures(verOk, null);
      const pass = f.ratio === null;
      push('E6', '没有 features.json 时完备度只能是 null，不得判满分', pass, `ratio=${f.ratio} note=${f.note}`);
    }

    // E7 SKIP 剔除分母，UNSUPPORTED 保留在分母
    {
      const feats = [
        { plugin: 'p', api: 'a', status: 'PASS' },
        { plugin: 'p', api: 'b', status: 'PASS' },
        { plugin: 'p', api: 'c', status: 'SKIP' },
        { plugin: 'p', api: 'd', status: 'UNSUPPORTED' },
      ];
      const f = judgeFeatures(verOk, { features: feats });
      const pass = f.total === 3 && f.skipped === 1 && f.unsupported === 1 && f.reached === 2;
      push('E7', 'SKIP 不进分母、UNSUPPORTED 进分母', pass,
        `total=${f.total} skipped=${f.skipped} unsupported=${f.unsupported} reached=${f.reached}`);
    }

    // E8 V6 日志有致命命中时，即使逐条 PASS 也不算达成
    {
      const ver = { ...verOk, checks: verOk.checks.map((c) => (c.id === 'V6' ? { ...c, status: 'fail' } : c)) };
      const f = judgeFeatures(ver, { features: [{ plugin: 'p', api: 'a', status: 'PASS', logClean: false }] });
      const pass = f.reached === 0;
      push('E8', 'hilog 有致命命中时 PASS 项不得计入达成', pass, `reached=${f.reached} note=${f.note}`);
    }

    // E9 人工修复数无法计算时不得判 0（非 git 仓库）
    {
      const blockers = buildBlockers({
        project: judgeProject({ build: buildOk, verification: verOk }),
        gates: { buildGate: true, deviceGate: true, completeChain: true },
        features: judgeFeatures(verOk, man2), manual: { count: null }, triageStats: null, manifest: man2, verification: verOk,
      });
      const pass = blockers.some((b) => b.includes('人工修复数无法计算'));
      push('E9', '人工修复数算不出来时必须 blocker，不得默认 0', pass, JSON.stringify(blockers));
    }

    // E10 人工修复 > 0 必须 blocker
    {
      const blockers = buildBlockers({
        project: judgeProject({ build: buildOk, verification: verOk }),
        gates: { buildGate: true, deviceGate: true, completeChain: true },
        features: judgeFeatures(verOk, man2), manual: { count: 2 }, triageStats: null, manifest: man2, verification: verOk,
      });
      const pass = blockers.some((b) => b.includes('人工修复 2 处'));
      push('E10', '人工修复 > 0 必须 blocker', pass, JSON.stringify(blockers));
    }

    // E11 判型有未判定必须 blocker
    {
      const blockers = buildBlockers({
        project: judgeProject({ build: buildOk, verification: verOk }),
        gates: { buildGate: true, deviceGate: true, completeChain: true },
        features: judgeFeatures(verOk, man2), manual: { count: 0 },
        triageStats: { undetermined: 2 }, manifest: man2, verification: verOk,
      });
      const pass = blockers.some((b) => b.includes('2 个未判定'));
      push('E11', '判型有未判定必须 blocker（「待定」不是结论）', pass, JSON.stringify(blockers));
    }

    // E12 每一步都必须带可复核的 detail，不能只有布尔
    {
      const project = judgeProject({ build: buildOk, verification: verOk });
      const pass = project.steps.every((s) => typeof s.detail === 'string' && s.detail.length > 0);
      push('E12', '五步链每一步都必须带 detail（可复核证据）', pass,
        JSON.stringify(project.steps.map((s) => `${s.id}:${(s.detail ?? '').slice(0, 20)}`)));
    }

    // E13 增量 build.json（--only S2b 产物）无产物清单，但完整构建的清单在别处
    {
      const incremental = { gate: { open: true, reason: 'S2b pass' }, hapArtifacts: [] };
      const full = { hapArtifacts: [{ rel: 'entry-default-signed.hap', signed: true }] };
      const p = judgeProject({ build: incremental, verification: verOk, hapFallback: full });
      const c3 = p.steps.find((s) => s.id === 'C3');
      const pass = p.complete === true && c3.ok === true && c3.detail.includes('build-artifacts.json');
      push('E13', '增量 build.json 无产物清单时回退读 build-artifacts.json，不误判构建失败', pass,
        JSON.stringify(p.steps.map((s) => `${s.id}:${s.ok}`)));
    }

    // E14 负向：两处清单都为空仍必须判失败，回退不得变成放行
    {
      const incremental = { gate: { open: true }, hapArtifacts: [] };
      const p = judgeProject({ build: incremental, verification: verOk, hapFallback: { hapArtifacts: [] } });
      const pass = p.complete === false
        && p.steps.find((s) => s.id === 'C2').ok === false
        && p.steps.find((s) => s.id === 'C3').ok === false;
      push('E14', '负向：两处产物清单都为空仍判链路未走完', pass,
        JSON.stringify(p.steps.map((s) => `${s.id}:${s.ok}`)));
    }

    // E15 build.json 已有清单时优先使用，不被可能过期的 build-artifacts.json 覆盖
    {
      const stale = { hapArtifacts: [{ rel: 'stale-unsigned.hap', signed: false }] };
      const r = resolveHapArtifacts(buildOk, stale);
      const pass = r.source === 'build.json:hapArtifacts' && r.artifacts[0].signed === true;
      push('E15', 'build.json 有清单时优先使用，不被 build-artifacts.json 覆盖', pass,
        JSON.stringify(r));
    }

    // E16 清单形态判别：只认"有 status"的才是探针结果；期望清单必须被识别出来（负向）
    {
      const probe = { features: [{ id: 'F1', status: 'PASS' }, { id: 'F2', status: 'FAIL' }] };
      const expect = { schema: 'feature-manifest@1', features: [{ id: 'F1', expect: { text: '设置' } }] };
      const empty = { features: [] };
      const pass = manifestKind(probe) === 'probe'
        && manifestKind(expect) === 'expectation'
        && manifestKind(empty) === 'none'
        && manifestKind(null) === 'none';
      push('E16', '清单形态：有 status 判 probe，只有 expect 判 expectation，空/null 判 none（负向：期望清单不得被当成结果）',
        pass, `${manifestKind(probe)}/${manifestKind(expect)}/${manifestKind(empty)}/${manifestKind(null)}`);
    }

    // E17 工具生成物必须排除，但 analysis_options/pubspec/main.dart 不得误排除
    {
      const generated = [
        '.metadata',
        'lib/l10n/gen/app_localizations.dart',
        'linux/flutter/generated_plugin_registrant.cc',
        'windows/flutter/generated_plugins.cmake',
        'ios/Runner/GeneratedPluginRegistrant.m',
        'ios/Flutter/ephemeral/flutter_native_integration.env',
        'macos/Flutter/ephemeral/Flutter-Generated.xcconfig',
      ];
      const kept = [
        'analysis_options.yaml', 'pubspec.yaml', 'lib/main.dart', 'lib/l10n/app_en.arb',
        'ios/Runner/Info.plist', 'android/app/build.gradle', 'ios/Runner/AppDelegate.swift',
      ];
      const pass = generated.every(isGeneratedArtifact) && kept.every((f) => !isGeneratedArtifact(f));
      push('E17', 'flutter 工具生成物排除，人工可改文件不误排除', pass,
        JSON.stringify({ generated, kept }));
    }

    // E18 负向：只读结果目录会漏掉工程内 provenance；两处合并后必须能归因
    {
      const projectDir = '/tmp/proj';
      const fromProject = { written: [{ path: 'pubspec.yaml', by: 'patch_ohos' }, { path: './ohos/entry/src/main/ets/EntryAbility.ets' }] };
      const fromResults = { written: [{ path: 'pubspec.yaml', by: 'patch_ohos' }, { path: 'custom.g.dart' }] };
      const onlyResults = mergeProvenancePaths(projectDir, [fromResults]);
      const both = mergeProvenancePaths(projectDir, [fromProject, fromResults]);
      const pass = !onlyResults.has('ohos/entry/src/main/ets/EntryAbility.ets')
        && both.has('ohos/entry/src/main/ets/EntryAbility.ets')
        && both.has('pubspec.yaml') && both.size === 3;
      push('E18', '负向：只读结果目录漏 provenance；工程内+归档合并后去重归因', pass,
        JSON.stringify({ onlyResults: [...onlyResults], both: [...both] }));
    }

    // E19 工具只插入白名单行 → 归属工具；多出未登记新增行 → 必须判人工
    {
      const diffOk = 'diff --git a/pubspec.yaml b/pubspec.yaml\n--- a/pubspec.yaml\n+++ b/pubspec.yaml\n@@ -1,0 +2,2 @@\n+  shared_preferences_ohos: 2.2.0\n+  url_launcher_ohos: 6.3.0\n';
      const diffBad = diffOk + '@@ -30,1 +30,1 @@\n-  simple_icons: ^14.6.1\n+  simple_icons: ^16.23.0\n';
      const ok = diffChangedLines(diffOk);
      const bad = diffChangedLines(diffBad);
      const allow = new Set(['  shared_preferences_ohos: 2.2.0', '  url_launcher_ohos: 6.3.0']);
      const passOk = ok.added.every((x) => allow.has(x)) && ok.removed.length === 0;
      const passBad = bad.added.every((x) => allow.has(x)) && bad.removed.length === 0;
      push('E19', 'pubspec 混合改动：白名单新增行可归因，混入手改的行必须判人工', passOk && !passBad,
        JSON.stringify({ added: bad.added.length, removed: bad.removed.length }));
    }

    // E20 负向：只有路径的 legacy provenance 不得被当成"按行核验通过"
    {
      const m = mergeProvenanceMap('/tmp/proj', [{ written: [{ path: 'pubspec.yaml', by: 'patch_ohos' }] }]);
      const entries = m.get('pubspec.yaml');
      const hasRich = Array.isArray(entries) && entries.some((e) => e.sha256
        || Array.isArray(e.allowedAdds) || Array.isArray(e.allowedReplacements));
      push('E20', 'legacy provenance 只有路径时标记为未按行核验（不冒充强证据）', !hasRich,
        JSON.stringify(entries));
    }

    // E21 flutter pub get 的平台目录 exclude 只算工具改动（正向）
    {
      const diff = `diff --git a/analysis_options.yaml b/analysis_options.yaml
--- a/analysis_options.yaml
+++ b/analysis_options.yaml
@@ -1,0 +1,4 @@
+analyzer:
+  exclude:
+    - build/**
+    - android/**
`;
      push('E21', 'flutter pub get 自动追加的平台目录 exclude 归因给工具', isPubGetExcludeOnlyDiff(diff) === true,
        JSON.stringify(isPubGetExcludeOnlyDiff(diff)));
    }

    // E22 负向：同一文件里混进人工 linter 规则 → 必须判人工
    {
      const diff = `diff --git a/analysis_options.yaml b/analysis_options.yaml
--- a/analysis_options.yaml
+++ b/analysis_options.yaml
@@ -1,0 +1,3 @@
+analyzer:
+  exclude:
+    - build/**
+    - web/**
@@ -10,0 +11,2 @@
+linter:
+  rules:
`;
      push('E22', '负向：analysis_options 混入人工规则时不得被工具改动规则放走', isPubGetExcludeOnlyDiff(diff) === false,
        JSON.stringify(isPubGetExcludeOnlyDiff(diff)));
    }

    // E23 负向：未跟踪目录折叠（?? integration_test/）不得绕过子文件 provenance。
    //   旧实现用 `git status --porcelain`（无 -uall），新目录只显示成 `?? integration_test/`，与登记文件对不上 → 误判人工。
    {
      const dir = await createSelftestRepo();
      const rel = 'integration_test/flutter_ohos_e2e_test.dart';
      fs.mkdirSync(path.join(dir, 'integration_test'));
      const body = 'void main() {}\n';
      fs.writeFileSync(path.join(dir, rel), body);
      const sha = createHash('sha256').update(body, 'utf8').digest('hex');
      fs.mkdirSync(path.join(dir, '.flutter-ohos'));
      fs.writeFileSync(path.join(dir, '.flutter-ohos', 'provenance.json'),
        JSON.stringify({ written: [{ path: rel, by: 'e2e_probe', sha256: sha }] }));
      const clean = await countManualEdits(dir, dir);
      fs.writeFileSync(path.join(dir, rel), 'void main() { /* manual */ }\n');
      const tampered = await countManualEdits(dir, dir);
      fs.rmSync(dir, { recursive: true, force: true });
      const pass = clean.count === 0 && tampered.count === 1;
      push('E23', '负向：未跟踪目录折叠不得绕过子文件 provenance；子文件哈希不符仍判人工',
        pass, `untracked=${clean.count} tampered=${tampered.count} total=${clean.totalChanged}`);
    }

    // E24 负向：同一文件被两个工具各写一条 allowedAdds，必须取并集核对。
    //   逐条比对会把另一工具合法的行误判人工（patch_ohos 注入 T0 依赖、e2e_probe 注入
    //   integration_test，写的是同一个 pubspec.yaml）。
    {
      const dir = await createSelftestRepo();
      const pub = path.join(dir, 'pubspec.yaml');
      const lineA = '  shared_preferences_ohos: 2.2.0';
      const lineB = '  integration_test: any';
      fs.appendFileSync(pub, lineA + '\n' + lineB + '\n');
      const known = mergeProvenanceMap(dir, [{ written: [
        { path: 'pubspec.yaml', by: 'patch_ohos', allowedAdds: [lineA] },
        { path: 'pubspec.yaml', by: 'e2e_probe', allowedAdds: [lineB] },
      ] }]);
      const entries = known.get('pubspec.yaml');
      const union = await attributedByProvenance(dir, 'pubspec.yaml', entries);
      fs.appendFileSync(pub, '  some_manual_dep: ^1.0.0\n');
      const mixed = await attributedByProvenance(dir, 'pubspec.yaml', entries);
      fs.rmSync(dir, { recursive: true, force: true });
      const pass = entries.length === 2 && union.attributed === true && mixed.attributed === false;
      push('E24', '负向：两工具各登记一条 allowedAdds 取并集可归因；混入第三条手改行必须判人工',
        pass, `entries=${entries.length} union=${union.attributed}/${union.reason} mixed=${mixed.attributed}/${mixed.reason}`);
    }

    // E25 allowedReplacements：登记过的“旧值→新值”可归因，未登记的删除仍判人工
    {
      const dir = await createSelftestRepo();
      const pub = path.join(dir, 'pubspec.yaml');
      const original = '  simple_icons: ^14.6.1';
      const target = '  simple_icons: ^16.23.0';
      fs.appendFileSync(pub, original + '\n');
      await run('git', ['-C', dir, 'add', 'pubspec.yaml'], { timeoutMs: 30_000 });
      await run('git', ['-C', dir, 'commit', '-q', '-m', 'add-icons'], { timeoutMs: 30_000 });
      fs.writeFileSync(pub, fs.readFileSync(pub, 'utf8').replace(original, target));
      const entries = [{ path: 'pubspec.yaml', by: 'patch_ohos', allowedReplacements: [{ from: original, to: target }] }];
      const ok = await attributedByProvenance(dir, 'pubspec.yaml', entries);
      fs.appendFileSync(pub, '  manual_dep: ^1.0.0\n');
      const bad = await attributedByProvenance(dir, 'pubspec.yaml', entries);
      fs.rmSync(dir, { recursive: true, force: true });
      const pass = ok.attributed === true && bad.attributed === false;
      push('E25', '负向：allowedReplacements 可归因版本替换；未登记新增行仍判人工',
        pass, `ok=${ok.attributed}/${ok.reason} bad=${bad.attributed}/${bad.reason}`);
    }

    // E26 审计对象：toplevel 必须等于工程目录；外层仓库/无仓库都不算（负向）
    {
      const ok = isOwnRepo('/work/proj', '/work/proj');
      const outer = isOwnRepo('/work', '/work/proj');
      const none = isOwnRepo(null, '/work/proj');
      const pass = ok === true && outer === false && none === false;
      push('E26', '审计对象：toplevel==工程目录才算可审计；外层仓库或非仓库必须拒绝（负向）',
        pass, `ok=${ok} outer=${outer} none=${none}`);
    }

    // E27 auditScope 纯函数：独立仓库 / 已跟踪子树 / 未跟踪子树 / 逃出仓库 四种边界
    {
      const own = auditScope({ toplevel: '/work/proj', projectDir: '/work/proj', trackedInSubtree: 0 });
      const scoped = auditScope({ toplevel: '/work', projectDir: '/work/proj/packages/app', trackedInSubtree: 12 });
      const untracked = auditScope({ toplevel: '/work', projectDir: '/work/proj', trackedInSubtree: 0 });
      const escape = auditScope({ toplevel: '/work/a', projectDir: '/work/b', trackedInSubtree: 3 });
      const none = auditScope({ toplevel: null, projectDir: '/work/proj', trackedInSubtree: 0 });
      const pass = own.scope === 'own-repo' && own.prefix === ''
        && scoped.scope === 'scoped-repo' && scoped.prefix === 'proj/packages/app'
        && untracked.scope === 'none' && untracked.reason === 'in-repo-but-untracked'
        && escape.scope === 'none'
        && none.scope === 'none' && none.reason === 'not-a-git-repo';
      push('E27', '审计作用域：独立仓库/已跟踪子树可审计；未跟踪子树、越出仓库、非仓库必须拒绝（负向）',
        pass, `own=${own.scope}/${own.prefix} scoped=${scoped.scope}/${scoped.prefix} untracked=${untracked.scope}/${untracked.reason} escape=${escape.scope} none=${none.scope}/${none.reason}`);
    }

    // E28 scoped-repo 真实 git：子包审计只数子包内改动，兄弟目录的改动不得混入
    {
      const dir = await createSelftestRepo();
      const app = path.join(dir, 'packages', 'app');
      fs.mkdirSync(path.join(app, 'lib'), { recursive: true });
      fs.writeFileSync(path.join(app, 'pubspec.yaml'), 'name: app\n');
      fs.writeFileSync(path.join(app, 'lib', 'main.dart'), 'void main() {}\n');
      fs.writeFileSync(path.join(dir, 'sibling.txt'), 'base\n');
      await run('git', ['-C', dir, 'add', '-A'], { timeoutMs: 30_000 });
      await run('git', ['-C', dir, 'commit', '-q', '-m', 'add-app'], { timeoutMs: 30_000 });
      // 子包内 1 处改动 + 仓库根 1 处改动：只有前者该被计入
      fs.writeFileSync(path.join(app, 'lib', 'main.dart'), 'void main() { print(1); }\n');
      fs.writeFileSync(path.join(dir, 'sibling.txt'), 'changed-outside\n');
      const r = await countManualEdits(app, app);
      fs.rmSync(dir, { recursive: true, force: true });
      const pass = r.count === 1 && r.scope === 'scoped-repo'
        && r.totalChanged === 1 && (r.manualFiles ?? []).join(',') === 'lib/main.dart';
      push('E28', '负向：父仓库内已跟踪子包按子树审计，子包外兄弟改动不得计入',
        pass, `count=${r.count} scope=${r.scope}/${r.scopePrefix} total=${r.totalChanged} manual=${(r.manualFiles ?? []).join(',')} outside=${r.outsideScopeIgnored}`);
    }

    // E29 父仓库内但子树零跟踪文件（被外层 gitignore 的典型形态）→ 必须仍判 null
    {
      const dir = await createSelftestRepo();
      const sub = path.join(dir, '_cache', 'proj');
      fs.mkdirSync(sub, { recursive: true });
      fs.writeFileSync(path.join(sub, 'pubspec.yaml'), 'name: proj\n');
      const r = await countManualEdits(sub, sub);
      fs.rmSync(dir, { recursive: true, force: true });
      const pass = r.count === null && r.scope === 'none';
      push('E29', '负向：父仓库内的未跟踪子目录不得因外层 toplevel 可用而报数字（不判 0）',
        pass, `count=${r.count} scope=${r.scope} note=${String(r.note).slice(0, 40)}`);
    }

    // E30 根本不是仓库的目录 → null（不得因 git 向上查找而误报）
    {
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'foh-plain-')));
      fs.writeFileSync(path.join(dir, 'pubspec.yaml'), 'name: plain\n');
      const r = await countManualEdits(dir, dir);
      fs.rmSync(dir, { recursive: true, force: true });
      const pass = r.count === null && r.scope === 'none';
      push('E30', '负向：非仓库目录不得给出 0 或任何计数（不判 0）',
        pass, `count=${r.count} scope=${r.scope}`);
    }

    const failed = results.filter((r) => !r.pass);
    await emit({
      schema: 'flutter-ohos-expert/eval-selftest@1',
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
  const dir = path.resolve(args.dir ?? args._[0] ?? '.flutter-ohos');
  const projectDir = path.resolve(args.project ?? path.dirname(dir));
  const outPath = args.output ?? path.join(dir, ARTIFACTS.evalReport ?? 'eval-report.json');

  const build = await probe(dir, ARTIFACTS.build ?? 'build.json', (j) => j);
  const buildResult = await probe(dir, ARTIFACTS.buildResult ?? 'build-artifacts.json', (j) => j);
  const verification = await probe(dir, ARTIFACTS.verification ?? 'verification-report.json', (j) => j);
  const triage = await probe(dir, ARTIFACTS.triage ?? 'triage.json', (j) => j);
  const manifestPath = args.manifest ?? path.join(dir, 'features.json');
  const manifest = (await readJson(manifestPath)).value ?? null;

  // 清单形态判别：探针结果每条都带 status；期望清单（feature-manifest@1）只有 expect。
  // 两者的 features 数组长得像，取数口径却完全不同 —— 必须按形态分流，不能靠文件名。
  const kind = manifestKind(manifest);
  const isProbeManifest = kind === 'probe';

  // ── ① 编译成功率（单项目口径；多项目由 benchmarks/projects.yaml 汇总）──
  const project = judgeProject({
    build: build.value ?? null,
    verification: verification.value ?? null,
    hapFallback: buildResult.value ?? null,
  });

  // ── ② 功能完备度 ──
  //
  // ★ 只有"探针结果"才能折算完备度。实测踩到：把功能清单（期望清单，
  //   feature-manifest@1，只有 expect 没有 status）当成 --manifest 传进来，
  //   judgeFeatures 找不到 status → 逐条 PASS 数为 0 → 报"完备度 0.0%（0/15）"。
  //   这个数字看起来像"迁移彻底失败"，真相是"喂错了文件"。必须显式拒绝，
  //   不能让一个参数事故冒充质量结论。
  const expectationOnly = kind === 'expectation';
  const features = expectationOnly
    ? {
        total: null,
        reached: null,
        ratio: null,
        note: '传入的是期望清单（无 status 字段），不是探针结果 —— 拒绝折算（请指向 <state>/features.json）',
        wrongManifest: true,
      }
    : judgeFeatures(verification.value ?? null, manifest);

  // ── ③ 人工修复数 ──
  const manual = await countManualEdits(projectDir, dir);

  // ── 判型覆盖（辅助指标：证明"没有靠乱改过关"）──
  const triageStats = triage.value
    ? {
        total: (triage.value.packages ?? []).length,
        byType: (triage.value.packages ?? []).reduce((m, p) => {
          m[p.type] = (m[p.type] ?? 0) + 1;
          return m;
        }, {}),
        undetermined: (triage.value.packages ?? []).filter((p) => p.type === 'T?').length,
      }
    : null;

  // ── 闸门判定 ──
  const gates = {
    buildGate: build.value?.gate?.open ?? null,
    deviceGate: verification.value?.gate?.open ?? null,
    completeChain: project.complete,
  };

  const blockers = buildBlockers({
    project,
    gates,
    features,
    manual,
    triageStats,
    manifest,
    verification: verification.value ?? null,
  });

  const payload = {
    schema: 'flutter-ohos-expert/eval-report@1',
    ok: blockers.length === 0,
    generatedAt: new Date().toISOString(),
    project: projectDir,
    artifactsDir: dir,

    capabilityOutcomes: summarizeFeatureCapabilities(isProbeManifest ? manifest.features : [], {
      verified: features.verified === true,
    }),

    // ★ 三个数字，每个都带来源
    metrics: {
      compileSuccess: {
        value: project.complete,
        display: project.complete ? '通过（五步全链走完）' : '失败',
        steps: project.steps,
        source: { file: `${ARTIFACTS.build ?? 'build.json'} + ${ARTIFACTS.verification ?? 'verification-report.json'}`, field: 'gate.open / checks[id].status' },
      },
      featureCompleteness: {
        value: features.ratio,
        display: features.ratio == null
          ? '无法计算'
          : `${(features.ratio * 100).toFixed(1)}%（${features.reached}/${features.total}）`
            + (features.unsupported ? `，${features.unsupported} 项不支持` : '')
            + (features.failed ? `，${features.failed} 项失败` : '')
            + (features.skipped ? `，${features.skipped} 项 SKIP` : ''),
        total: features.total,
        reached: features.reached,
        unsupported: features.unsupported ?? 0,
        failed: features.failed ?? 0,
        skipped: features.skipped ?? 0,
        note: features.note,
        // 取数来源按实际清单形态写，不写死。
        // 实测教训：探针模式（features 每条带 status+logClean）被写成
        // "checks[id=V6,V7,V9]" 后，数字对但出处错 —— 复核的人按这个字段去找
        // 会找不到依据，等于给了一个假的可追溯性。
        source: {
          file: 'features.json + verification-report.json',
          field: isProbeManifest
            ? 'features[].status/logClean + checks[id=V6,V7,V10]'
            : 'checks[id=V6,V7,V9]（[E2E] 自报口径）',
        },
      },
      manualEdits: {
        value: manual.count,
        display: manual.count == null ? '无法计算' : `${manual.count} 处`,
        detail: manual,
        source: { file: 'git status --porcelain --untracked-files=all + provenance.json', field: '未被 provenance 记录且被改动的文件' },
      },
      // ★ 这不是第四个验收指标，是**分母归因**：
      //   上游源码自身在当前 Dart/SDK 上就不成立时，不能把这次失败算到"鸿蒙适配能力"头上。
      //   但它仍留在原始分母里，由 scorecard 单列，不偷偷把成功率改高。
      admission: classifyAdmission(build.value ?? null),
    },

    gates,
    triage: triageStats,
    blockers,
    conclusion: blockers.length === 0 ? 'accept' : 'reject',

    // 复现指令：第三方照这条照着重跑，应得到同样的三个数字
    reproduce: [
      `node scripts/doctor.mjs --project ${projectDir}`,
      `node scripts/scan_project.mjs --project ${projectDir}`,
      `node scripts/triage_plugins.mjs --project ${projectDir}`,
      `node scripts/patch_ohos.mjs --project ${projectDir} --write`,
      'node scripts/build_api_index.mjs',
      `node scripts/gen_bridge.mjs --triage ${path.join(dir, 'triage.json')} --write`,
      `node scripts/build.mjs --project ${projectDir}`,
      `node scripts/parse_errors.mjs --build ${path.join(dir, 'build.json')}`,
      `node scripts/verify_device.mjs --project ${projectDir}`,
      `node scripts/eval_report.mjs --dir ${dir} --project ${projectDir}`,
    ],
  };

  await ensureDir(path.dirname(outPath));
  await writeJson(outPath, payload);
  await emit(payload, { exitCode: payload.ok ? 0 : 1 });
}

if (isCliEntry(import.meta.url)) mainFn().catch(async (e) => {
  await emit({
    schema: 'flutter-ohos-expert/eval-report@1',
    ok: false,
    error: e?.message ?? String(e),
    stack: e?.stack ?? '',
  }, { exitCode: 2 });
});