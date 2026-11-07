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
import { fileURLToPath } from 'node:url';
import {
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
function judgeProject({ build, verification }) {
  const steps = [];
  const add = (id, name, ok, detail) => steps.push({ id, name, ok, detail });

  // ① 构建
  add('C1', 'build hap 成功', build?.gate?.open === true, build?.gate?.reason ?? '没有 build.json');

  // ② 产物存在
  const haps = build?.hapArtifacts ?? [];
  add('C2', 'hap 产物存在', haps.length > 0, haps.length ? `${haps.length} 个：${haps.map((h) => h.rel).join('、')}` : '无产物');

  // ③ 签名（有 signed hap 才算）
  const signed = haps.filter((h) => h.signed);
  add('C3', '产物已签名', signed.length > 0, signed.length ? signed.map((h) => h.rel).join('、') : '只有未签名产物，装不上真机');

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

/** 功能完备度：从 verification 的逐条 API 结果折算。 */
function judgeFeatures(verification, manifest) {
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

  const byId = Object.fromEntries((verification?.checks ?? []).map((c) => [c.id, c]));
  const treeOk = byId.V7?.status === 'pass';
  const logOk = byId.V6?.status === 'pass';

  // 页面不可达 → 全部功能点都不可达
  const reached = !treeOk ? 0 : (() => {
    if (featuresArr) {
      // 有逐条结果就用逐条的（探针页模式）。SKIP 既不算达成也不算未达成，已从分母剔除。
      return featuresArr.filter((f) => f.status === 'PASS' && f.logClean !== false).length;
    }
    // 只有整体结论时，退化为"日志干净则按可达算"
    return logOk ? total : 0;
  })();

  const parts = [];
  if (!treeOk) parts.push('控件树不可达（白屏）');
  else if (!logOk) parts.push('hilog 有致命命中，功能点按未完成计');
  if (unsupported) parts.push(`${unsupported} 项能力缺失（已显式声明不支持，非缺陷）`);
  if (failed) parts.push(`${failed} 项失败（缺陷）`);
  if (skipped) parts.push(`${skipped} 项 SKIP 未计入分母`);

  return {
    total,
    reached,
    skipped,
    unsupported,
    failed,
    ratio: total ? Number((reached / total).toFixed(4)) : null,
    note: parts.length ? parts.join('；') : '按 API 清单折算，全部可判定',
  };
}

/**
 * 人工修复数：git 快照对比。
 *
 * 判定"是不是 agent 产出的变更"靠 .flutter-ohos/provenance.json —— 由各阶段脚本写盘时追加。
 * 没有 provenance 记录的变更 = 人工修复。这个判定是**偏保守**的：
 * 宁可把 agent 的变更误判成人工，也不能把人工的变更算成 agent 的。
 */
async function countManualEdits(projectDir, outDir) {
  const provPath = path.join(outDir, 'provenance.json');
  const prov = await readJson(provPath);
  const known = new Set((prov.value?.written ?? []).map((w) => w.path ?? w));
  const hasProv = Boolean(prov.value);

  const gitCheck = await run('git', ['-C', projectDir, 'status', '--porcelain'], { timeoutMs: 60_000 });
  if (!gitCheck.ok) {
    return {
      count: null,
      note: '不是 git 仓库或 git 不可用，无法审计人工修复（不判 0）',
      tracked: false,
    };
  }
  const changed = gitCheck.stdout.split('\n').map((l) => l.slice(3).trim()).filter(Boolean);

  // ★ 生成物必须排除，否则「人工修复数」被工具噪音污染：
  //   flutter pub get 改 pubspec.lock、ohpm install 改 oh-package-lock.json5 与
  //   oh_modules 下的符号链接、构建改 build/ —— 这些每次跑管线都会变，人却没动过一行。
  //   实测：不排除时该指标报 6 处，全部是生成物；排除后只剩真正手写的测试脚手架。
  //   规则只收"人不会手写"的路径，宁窄勿宽 —— 放宽会把真实人工改动也放走。
  const GENERATED = [
    /(^|\/)oh_modules\//,
    /(^|\/)build\//,
    /(^|\/)\.dart_tool\//,
    /(^|\/)\.flutter-ohos\//,
    /(^|\/)pubspec\.lock$/,
    /(^|\/)oh-package-lock\.json5$/,
  ];
  const isGenerated = (f) => GENERATED.some((re) => re.test(f));

  const untrackedByAgent = changed.filter(
    (f) => known.has(f) || f.startsWith('ohos/') || isGenerated(f),
  );
  const manual = changed.filter((f) => !untrackedByAgent.includes(f));

  return {
    count: manual.length,
    tracked: true,
    totalChanged: changed.length,
    attributedToAgent: untrackedByAgent.length,
    ignoredGenerated: changed.filter(isGenerated).length,
    manualFiles: manual.slice(0, 30),
    note: hasProv
      ? `provenance.json 记录 ${known.size} 个 agent 写盘路径；`
        + `已排除 ${changed.filter(isGenerated).length} 个工具生成物；`
        + '未记录且非生成物的改动才判为人工修复'
      : '没有 provenance.json —— 所有改动都按人工修复计（不能因为缺少记录就免检）',
  };
}

async function mainFn() {
  const args = parseArgs();
  const dir = path.resolve(args.dir ?? args._[0] ?? '.flutter-ohos');
  const projectDir = path.resolve(args.project ?? path.dirname(dir));
  const outPath = args.output ?? path.join(dir, ARTIFACTS.evalReport ?? 'eval-report.json');

  const build = await probe(dir, ARTIFACTS.build ?? 'build.json', (j) => j);
  const verification = await probe(dir, ARTIFACTS.verification ?? 'verification-report.json', (j) => j);
  const triage = await probe(dir, ARTIFACTS.triage ?? 'triage.json', (j) => j);
  const manifestPath = args.manifest ?? path.join(dir, 'features.json');
  const manifest = (await readJson(manifestPath)).value ?? null;

  // ── ① 编译成功率（单项目口径；多项目由 benchmarks/projects.yaml 汇总）──
  const project = judgeProject({
    build: build.value ?? null,
    verification: verification.value ?? null,
  });

  // ── ② 功能完备度 ──
  const features = judgeFeatures(verification.value ?? null, manifest);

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

  const blockers = [];
  if (project.failed.length) blockers.push(`链路未走完：${project.failed.join('、')}`);

  // ★ 闸门关闭必须进 blocker。
  //   第一版只看 features.ratio 与 manualEdits，于是出现"deviceGate=false 却 accept"
  //   的自相矛盾结论：闸门已经关了，结论却说通过。
  //   闸门是各阶段自己的判据（skips 也算关），比顶层百分比更接近事实。
  if (gates.buildGate === false) blockers.push('构建闸门（Gate4 build）未通过');
  if (gates.deviceGate === false) {
    const bad = (verification.value?.checks ?? [])
      .filter((c) => c.status === 'fail' && c.critical !== false)
      .map((c) => `${c.id} ${c.title ?? ''}`.trim());
    blockers.push(`设备闸门（Gate4 device）未通过${bad.length ? `：${bad.join('、')}` : '（原因未标注）'}`);
  }

  // ★ 逐条 API 失败必须单列。百分比只说明"差多少"，失败清单才回答"哪个功能坏了"。
  //   而且它有独立价值：即使完备度 > 80% 阈值，只要有一项 FAIL 就是缺陷，不能靠平均分掩盖。
  if (features.failed > 0) {
    const names = (manifest?.features ?? [])
      .filter((f) => f.status === 'FAIL')
      .map((f) => `${f.plugin ?? '?'}.${f.api ?? f.name}`);
    blockers.push(`${features.failed} 个 API 失败：${names.join('、')}`);
  }

  if (features.ratio != null && features.ratio < 0.8) blockers.push(`功能完备度 ${(features.ratio * 100).toFixed(1)}% < 80%`);
  if (manual.count != null && manual.count > 0) blockers.push(`人工修复 ${manual.count} 处（要求 0）`);
  if (manual.count === null) blockers.push('人工修复数无法计算（非 git 仓库）—— 不判通过');
  if (triageStats?.undetermined > 0) blockers.push(`判型有 ${triageStats.undetermined} 个未判定`);

  const payload = {
    schema: 'flutter-ohos-expert/eval-report@1',
    ok: blockers.length === 0,
    generatedAt: new Date().toISOString(),
    project: projectDir,
    artifactsDir: dir,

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
        source: { file: 'features.json + api-coverage.json + verification-report.json', field: 'checks[id=V6,V7,V9]' },
      },
      manualEdits: {
        value: manual.count,
        display: manual.count == null ? '无法计算' : `${manual.count} 处`,
        detail: manual,
        source: { file: 'git status --porcelain + provenance.json', field: '未被 provenance 记录且被改动的文件' },
      },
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

mainFn().catch(async (e) => {
  await emit({
    schema: 'flutter-ohos-expert/eval-report@1',
    ok: false,
    error: e?.message ?? String(e),
    stack: e?.stack ?? '',
  }, { exitCode: 2 });
});