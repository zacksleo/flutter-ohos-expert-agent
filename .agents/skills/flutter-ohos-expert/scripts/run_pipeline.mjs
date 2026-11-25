#!/usr/bin/env node
/**
 * 一条命令重跑四阶段，产出可复核的 pipeline.json。
 *
 * 为什么必须有这个脚本（而不是把命令贴进文档）：
 *   验收要的是"第三方重跑能复现"，不是"我们跑过一次"。命令贴进文档有三个失效点：
 *   ① 环境变量（flutter 的 bin 目录、DEVECO_SDK_HOME、ohpm/hvigor 的 PATH）漏一个，
 *      失败现象与迁移能力无关，却会被当成本工具链跑不通；
 *   ② 中间产物的落盘位置与文件名靠人记，复核时对不上号；
 *   ③ 每一阶段的 rc / 耗时 / 闸门没有统一记录，回看时分不清"当时到底跑到哪一步"。
 *   这三件事都是确定性的，交给脚本。
 *
 * 它只做编排，不做判定：每一步的判据仍在各阶段脚本里。本脚本产出的
 * pipeline.json 只是"谁跑了、跑成什么样、产物在哪"的可核对账本。
 *
 * 用法：
 *   node scripts/run_pipeline.mjs \
 *     --project benchmarks/_cache/l1_ollama --id l1_ollama \
 *     --results benchmarks/results/l1_ollama-accept-20261110 \
 *     --manifest benchmarks/features/l1_ollama.json \
 *     --sdk-home /Applications/DevEco-Studio.app/Contents/sdk
 */

import path from 'node:path';
import { statSync, unlinkSync } from 'node:fs';
import { copyFile, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  ensureDir,
  isFile,
  isDir,
  parseArgs,
  readJson,
  resolveFlutter,
  resolveSdkRoot,
  resolveTool,
  run,
  writeJson,
} from './shared/utils.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** <repo>/.agents/skills/flutter-ohos-expert/scripts → 上四级是仓库根。 */
const REPO_ROOT = path.resolve(HERE, '../../../..');

/**
 * 阶段表。顺序与 SKILL.md 的流水线一致，不可颠倒。
 *
 * artifacts 里列的是"该阶段应当落盘的产物"。缺失不判失败（有的阶段在特定
 * 输入下合法地不产出），但会写进 missingArtifacts 让人看见 —— 静默缺失
 * 比明确缺失危险得多。
 */
/**
 * 内层 `flutter pub deps` 的超时（scan_project.mjs 的 resolveDeps 用 180s）。
 * ★ 外层 scan 阶段必须严格长于它，否则外层先被杀，内层那条"结构化超时结论"
 *   永远写不出来 —— 实测 l2_pikapika：两者都是 180s，结果 scan 阶段 rc=null、
 *   stdoutBytes=0，项目在账本里退化成"没跑到分型"，而不是"依赖下载超时"。
 *   归因方向错了，下一刀就会切向代码而不是网络。
 */
const SCAN_INNER_PUB_DEPS_TIMEOUT_MS = 180_000;
/** 外层留 120s 余量：内层超时后 scan 还要落 JSON、process 退出。 */
const SCAN_STAGE_TIMEOUT_MS = SCAN_INNER_PUB_DEPS_TIMEOUT_MS + 120_000;

const STAGES = [
  {
    id: 'doctor',
    label: '阶段 1 环境就绪',
    script: 'doctor.mjs',
    timeoutMs: 180_000,
    artifacts: ['doctor.json'],
    argv: (ctx) => ['--project', ctx.projectDir],
    gateOf: (j) => j?.gate ?? null,
  },
  {
    id: 'scan',
    label: '阶段 2 形态扫描',
    script: 'scan_project.mjs',
    timeoutMs: SCAN_STAGE_TIMEOUT_MS,
    artifacts: ['project-graph.json'],
    argv: (ctx) => ['--project', ctx.projectDir],
    gateOf: () => null,
  },
  {
    id: 'triage',
    label: '阶段 2 插件分型',
    script: 'triage_plugins.mjs',
    timeoutMs: 240_000,
    artifacts: ['triage.json'],
    argv: (ctx) => ['--graph', ctx.artifactPath('project-graph.json')],
    gateOf: (j) => j?.gate ?? null,
  },
  {
    id: 'community',
    label: '阶段 3 前置 社区适配检索（只读）',
    script: 'search_ohos_adaptation.mjs',
    timeoutMs: 600_000,
    artifacts: ['community-adaptation-search.json'],
    // ★ 本阶段**永远只读**：只检索、只出候选与决策问题，不改任何工程文件。
    //   换源必须由操作人员确认后单独跑 apply_community_override.mjs —— 全自动流水线
    //   里绝不允许替人做这个决定（用户明确要求「要先询问操作人员」）。
    //   --offline 时三源标 degraded 但仍产出结构化结果，流水线不会因此中断。
    argv: (ctx) => ['--from-triage', ctx.triagePath, '--out', ctx.ohosStateDir,
      ...(ctx.offline ? ['--offline'] : [])],
    gateOf: () => null, // 只读阶段不设闸门：搜不到适配版是完全合法的结果
  },
  {
    id: 'patch',
    label: '阶段 2′ 脚手架 + T0 依赖注入',
    script: 'patch_ohos.mjs',
    timeoutMs: 420_000,
    // --write 才会真正落盘。默认 dry-run 等于"只报告不干活"，验收场景下没有意义。
    artifacts: ['scaffold-report.json', 'migration-plan-scaffold.json'],
    argv: (ctx) => ['--project', ctx.projectDir, '--write',
      ...(ctx.triagePath && isFileSync(ctx.triagePath) ? ['--triage', ctx.triagePath] : [])],
    gateOf: (j) => j?.gate ?? null,
  },
  {
    id: 'build',
    label: '阶段 4 构建 S1–S8',
    script: 'build.mjs',
    timeoutMs: 900_000,
    artifacts: ['build.json', 'build-artifacts.json'],
    argv: (ctx) => ['--project', ctx.projectDir],
    gateOf: (j) => j?.gate ?? null,
  },
  {
    id: 'verify',
    label: '阶段 4 设备验证 + 外部探针',
    script: 'verify_device.mjs',
    timeoutMs: 900_000,
    artifacts: ['verification-report.json', 'features.json'],
    argv: (ctx) => ['--project', ctx.projectDir,
      ...(ctx.manifest ? ['--manifest', ctx.manifest] : []),
      ...(ctx.hap ? ['--hap', ctx.hap] : [])],
    gateOf: (j) => j?.gate ?? null,
  },
  {
    id: 'eval',
    label: '汇总 三个数字',
    script: 'eval_report.mjs',
    timeoutMs: 180_000,
    // project 传工程目录：人工修复数靠 git status 审计，指错目录会把"不可审计"当成通过。
    //
    // ★ 这里**不能**再把 --manifest 传给 eval（实测撞出，直接导致完备度报 0/15）：
    //   eval_report 的 --manifest 读的是"探针结果 features.json"，默认取 <dir>/features.json；
    //   而本脚本的 --manifest 是"功能清单（期望）"。传错文件后 eval 找不到带 status 的
    //   功能点，退回旧的 [E2E] 口径（V6/V7/V9 恒 skip）→ 完备度 0%。
    argv: (ctx) => ['--dir', ctx.ohosStateDir, '--project', ctx.projectDir],
    // ★ provenance.json 必须一起归档：它是"人工修复数"的归因依据。
    //   只归档 eval-report 而不归档 provenance 时，从结果目录复算会把工具的改动
    //   全算成人工（实测复算出 1 处，与 accept 时的 0 处矛盾）—— 证据链断在最后一步。
    artifacts: ['eval-report.json', 'provenance.json'],
    gateOf: () => null,
  },
];

/** isFile 是异步的，argv 构造是纯同步的 —— 这里需要一个同步判定。 */
function isFileSync(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * 从子进程 stdout 里取 JSON。
 * 拿不到就返回 null —— 不能"猜"一个空对象，那会让下游把失败当成功。
 */
function parseJsonOutput(stdout) {
  const s = String(stdout ?? '').trim();
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    // 有些脚本会在 JSON 前打印一行提示；退一步取最后一个完整 JSON 块
    const start = s.indexOf('{');
    if (start === -1) return null;
    try {
      return JSON.parse(s.slice(start));
    } catch {
      return null;
    }
  }
}

/** 仓库状态：commit + 是否有未提交改动。两者都是"这次结果对应哪份代码"的证据。 */
async function repoFacts() {
  const head = await run('git', ['-C', REPO_ROOT, 'rev-parse', 'HEAD'], { timeoutMs: 20_000 });
  const status = await run('git', ['-C', REPO_ROOT, 'status', '--porcelain'], { timeoutMs: 20_000 });
  return {
    commit: head.ok ? head.stdout.trim() : null,
    dirty: status.ok ? status.stdout.trim().length > 0 : null,
  };
}

/** 相对仓库根展示路径，避免把本机绝对路径写进可提交的产物。 */
function relToRepo(p) {
  if (!p) return null;
  const abs = path.resolve(p);
  const rel = path.relative(REPO_ROOT, abs);
  return rel.startsWith('..') ? abs : rel;
}

/**
 * 结果目录互斥锁（P-173）。
 *
 * 实测事故：两个 run_pipeline 同时写同一个 --results 目录，后结束的进程用
 * 自己的旧快照覆盖了先结束进程的 pipeline.json —— 磁盘上留下"7 个阶段全跑过"
 * 的产物，配上"只跑了 build 就失败"的结论，两者互相矛盾且无法察觉。
 * pipeline.json 是验收账本，绝不能由并发写入决定内容。
 *
 * 规则：O_EXCL 建锁；持锁进程仍存活且锁未超时 → 拒绝启动并报出持有者；
 * 进程退出即删除锁；超过 6 小时的锁视为残留（进程被 kill -9 时的兜底）。
 */
const LOCK_TTL_MS = 6 * 3600 * 1000;

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}

async function acquireResultsLock(dir, projectId) {
  const lockPath = path.join(dir, '.pipeline.lock');
  const body = JSON.stringify({ pid: process.pid, projectId, startedAt: new Date().toISOString() });
  const write = () => writeFile(lockPath, body, { flag: 'wx' });
  try {
    await write();
  } catch (e) {
    if (e?.code !== 'EEXIST') throw e;
    let info = null;
    try { info = JSON.parse(await readFile(lockPath, 'utf8')); } catch { info = null; }
    const ageMs = info?.startedAt ? Date.now() - Date.parse(info.startedAt) : Infinity;
    if (info && pidAlive(info.pid) && ageMs < LOCK_TTL_MS) {
      return { ok: false, holder: info, lockPath };
    }
    // 残留锁：覆盖并继续（覆盖前先删，wx 语义要求文件不存在）
    try { unlinkSync(lockPath); } catch {}
    await write();
  }
  process.on('exit', () => { try { unlinkSync(lockPath); } catch {} });
  return { ok: true, lockPath };
}

async function mainFn() {
  const args = parseArgs();

  // 用法说明要先于工程校验给出：首次使用时最可能的动作就是 --help 或参数写错，
  // 此时回一句"不是 Flutter 工程"会把参数问题误导成工程问题。
  if (args['self-test'] === true) {
    const cases = await runPipelineSelfTest();
    const ok = cases.every((c) => c.pass);
    console.log(JSON.stringify({
      schema: 'flutter-ohos-expert/pipeline-selftest@1',
      ok, pass: cases.filter((c) => c.pass).length, total: cases.length,
      fail: cases.filter((c) => !c.pass).length,
      failures: cases.filter((c) => !c.pass), cases,
    }, null, 2));
    return ok ? 0 : 2;
  }

  if (args.help || args.h) {
    console.log(JSON.stringify({
      schema: 'flutter-ohos-expert/pipeline@1',
      usage: 'node scripts/run_pipeline.mjs --project <工程目录> --id <条目id> --results <结果目录> [选项]',
      stages: STAGES.map((s) => `${s.id}(${s.script})`),
      options: {
        '--project': 'Flutter 工程目录（必须含 pubspec.yaml）',
        '--id': '基准条目 id，默认取工程目录名',
        '--results': '结果目录（必填，不自动猜；会进 git）',
        '--manifest': '功能清单（期望），传给 verify_device 用，不是 eval 的清单',
        '--flutter-bin': 'flutter 可执行文件所在目录，会前置进 PATH',
        '--sdk-home': 'DevEco sdk 根（$TOOL_HOME/sdk），会设 DEVECO_SDK_HOME 并派生 tools PATH',
        '--only': '只跑指定阶段（逗号分隔）',
        '--keep-going': '阶段失败不中断（默认遇错即停）',
        '--offline': '社区适配检索跳过网络（三源标 degraded，仍产出结构化结果）',
        '--self-test': '只跑本脚本的纯函数自检，不碰工程、不跑子进程',
      },
      exitCode: '跑了 eval → accept?0:1；未跑 eval（--only 分段）→ failed 为空则 0，否则 1',
      note: 'accept 仅在八阶段全过且 eval.ok 时为 true；未跑 eval 时 metrics 为 null 而非满分',
    }, null, 2));
    return 0;
  }

  const projectDir = path.resolve(args.project ?? '.');
  if (!(await isFile(path.join(projectDir, 'pubspec.yaml')))) {
    console.log(JSON.stringify({
      schema: 'flutter-ohos-expert/pipeline@1',
      ok: false,
      error: `${projectDir} 下没有 pubspec.yaml，不是 Flutter 工程`,
    }, null, 2));
    return 2;
  }

  const projectId = String(args.id ?? path.basename(projectDir));
  if (!args.results) {
    // 不自动猜目录：结果目录会进 git，猜错就是把产物写到了别处。
    console.log(JSON.stringify({
      schema: 'flutter-ohos-expert/pipeline@1',
      ok: false,
      error: '需要 --results <目录>（本脚本不替你决定结果往哪写）',
    }, null, 2));
    return 2;
  }
  const resultsDir = path.resolve(args.results);
  const outProjectDir = path.join(resultsDir, projectId);
  await ensureDir(outProjectDir);
  const lock = await acquireResultsLock(resultsDir, projectId);
  if (!lock.ok) {
    console.log(JSON.stringify({
      schema: 'flutter-ohos-expert/pipeline@1',
      ok: false,
      error: `结果目录已被另一个 run_pipeline 占用：${lock.lockPath}`,
      holder: lock.holder,
      fix: '等它结束再跑；若是被 kill -9 留下的残留锁，超过 6 小时后会自动忽略，或手工删除该锁文件',
    }, null, 2));
    return 2;
  }

  const ohosStateDir = path.join(projectDir, '.flutter-ohos');
  const manifest = args.manifest ? path.resolve(args.manifest) : null;
  const hapArg = args.hap ? path.resolve(args.hap) : null;
  const keepGoing = args['keep-going'] === true;
  const only = args.only ? String(args.only).split(',').map((s) => s.trim().toLowerCase()) : null;
  // 社区适配检索默认联网；--offline 用于无网/受限环境（结果仍结构化，只是三源标 degraded）
  const offline = args.offline === true;

  // ── 环境：把"必须先配好"的东西集中到一处 ──
  // PATH 里只加了 flutter bin 与 DevEco 的 ohpm/hvigor；
  // 真正的 SDK 路径判定仍由 doctor 做，这里不做第二套判据。
  const envPatch = {};
  const pathParts = [];
  if (args['flutter-bin']) pathParts.push(path.resolve(args['flutter-bin']));
  if (args['sdk-home']) {
    const sdkHome = path.resolve(args['sdk-home']);
    envPatch.DEVECO_SDK_HOME = sdkHome;
    const toolHome = path.dirname(sdkHome);
    for (const sub of ['tools/ohpm/bin', 'tools/hvigor/bin']) {
      const p = path.join(toolHome, sub);
      if (await isDir(p)) pathParts.push(p);
    }
    // hdc 在 SDK 的 toolchains 下，不在 tools/。少加这一段，doctor 的
    // env.vars.path_tools 会把"没配 PATH"判成 critical —— 与迁移能力无关的红灯。
    for (const sub of ['default/openharmony/toolchains', 'default/hms/toolchains']) {
      const p = path.join(sdkHome, sub);
      if (await isDir(p)) pathParts.push(p);
    }
  }
  if (pathParts.length) envPatch.PATH = [...pathParts, process.env.PATH ?? ''].join(path.delimiter);

  const envFacts = {
    node: process.version,
    flutter: (await resolveFlutter({ cwd: projectDir }))?.path ?? null,
    sdkRoot: (await resolveSdkRoot({ cwd: projectDir }))?.resolved ?? null,
    sdkHitLayer: (await resolveSdkRoot({ cwd: projectDir }))?.hitLayer ?? null,
    hdc: (await resolveTool('hdc', { cwd: projectDir }))?.path ?? null,
    DEVECO_SDK_HOME: envPatch.DEVECO_SDK_HOME ?? process.env.DEVECO_SDK_HOME ?? null,
    ...(await repoFacts()),
  };

  const ctx = {
    projectDir,
    ohosStateDir,
    manifest,
    offline,
    hap: hapArg ?? (await guessHap(projectDir)),
    triagePath: path.join(ohosStateDir, 'triage.json'),
    artifactPath: (name) => path.join(ohosStateDir, name),
  };

  const stages = [];
  const failed = [];
  let stoppedAt = null;

  for (const stage of STAGES) {
    if (only && !only.includes(stage.id)) continue;
    if (stoppedAt) {
      stages.push({ id: stage.id, label: stage.label, status: 'skipped', reason: `前序阶段 ${stoppedAt} 失败，未执行（--keep-going 可忽略）` });
      continue;
    }

    const startedAt = Date.now();
    const res = await run(process.execPath, [path.join(HERE, stage.script), ...stage.argv(ctx)], {
      cwd: REPO_ROOT,
      timeoutMs: stage.timeoutMs,
      env: envPatch,
    });
    const seconds = Number(((Date.now() - startedAt) / 1000).toFixed(1));
    const parsed = parseJsonOutput(res.stdout);
    const gate = stage.gateOf(parsed);

    // 产物收集：先记录期望与实际，再复制。复制失败不隐瞒。
    const artifacts = [];
    const missingArtifacts = [];
    const staleArtifacts = [];
    for (const name of stage.artifacts) {
      const src = path.join(ohosStateDir, name);
      if (!(await isFile(src))) { missingArtifacts.push(name); continue; }
      // ★ 产物新鲜度：上一轮遗留的同名报告不能当本轮的证据。
      //   实测反例：同一结果目录重跑时，verify 阶段提前失败，目录里仍留着上一轮
      //   的 verification-report.json，复制过去后看起来"验证跑过了"。
      //   只认 mtime 不早于本阶段开始（容 1s 时钟粒度）的产物。
      const mtimeMs = statSync(src).mtimeMs;
      if (!isArtifactFresh(mtimeMs, startedAt)) {
        staleArtifacts.push(`${name}（mtime ${new Date(mtimeMs).toISOString()} 早于本轮开始 ${new Date(startedAt).toISOString()}）`);
        missingArtifacts.push(`${name}（上一轮遗留，未复制）`);
        continue;
      }
      const dst = path.join(outProjectDir, name);
      try {
        await copyFile(src, dst);
        artifacts.push(name);
      } catch (e) {
        missingArtifacts.push(`${name}（复制失败：${e.message ?? e}）`);
      }
    }

    const ok = res.ok && res.code === 0;
    if (!ok) failed.push(stage.id);
    stages.push({
      id: stage.id,
      label: stage.label,
      status: ok ? 'pass' : 'fail',
      rc: res.code,
      seconds,
      stdoutBytes: String(res.stdout ?? '').length,
      gate,
      parsed: parsed ? summarize(parsed) : null,
      startedAt: new Date(startedAt).toISOString(),
      artifacts,
      missingArtifacts,
      ...(staleArtifacts.length ? { staleArtifacts } : {}),
      // 失败时留原文尾巴：这是唯一能判断"是脚本 bug 还是环境问题"的信息
      stdoutTail: ok ? undefined : String(res.stdout ?? '').slice(-1500),
      stderrTail: ok ? undefined : String(res.stderr ?? '').slice(-1500),
    });

    // 闸门明确关闭 = 该阶段判据没过，后续阶段没有意义。只认显式 false，
    // 不把"没给 gate"当失败 —— 缺字段不等于关门。
    if (!ok || (gate && gate.open === false)) {
      stoppedAt = stage.id;
      if (!keepGoing) continue;
      stoppedAt = null;
    }
  }

  const evalStage = stages.find((s) => s.id === 'eval');
  // ★ eval 以非零码退出（结论 reject）时它**仍然写了完整的 eval-report.json**。
  //   早先只认 rc===0，导致"编译成功=true、人工修复=2"这些真实数字被丢成 null，
  //   下游记分卡只能看到"没跑"，把编译成功漏算。这里只要报告是本轮产出就要取数；
  //   accept 另由 failed.length===0 把关，不因为读到报告就变成通过。
  const evalReportRaw = evalStage
    ? (await readJson(path.join(ohosStateDir, 'eval-report.json'))).value
    : null;
  const evalReportFresh = isFreshProof(evalReportRaw, evalStage);
  const evalJson = evalStage?.parsed?.schema === 'flutter-ohos-expert/eval-report@1' && evalReportFresh
    ? evalReportRaw
    : null;

  const payload = {
    schema: 'flutter-ohos-expert/pipeline@1',
    runId: path.basename(resultsDir),
    generatedAt: new Date().toISOString(),
    project: {
      id: projectId,
      root: relToRepo(projectDir),
      stateDir: relToRepo(ohosStateDir),
      evidenceDir: relToRepo(outProjectDir),
    },
    env: envFacts,
    stages,
    summary: {
      stagesRun: stages.filter((s) => s.status !== 'skipped').length,
      failed,
      stoppedAt,
      gates: {
        gate1: stages.find((s) => s.id === 'doctor')?.gate?.open ?? null,
        gate3: stages.find((s) => s.id === 'patch')?.gate?.open ?? null,
        buildGate: stages.find((s) => s.id === 'build')?.gate?.open ?? null,
        deviceGate: stages.find((s) => s.id === 'verify')?.gate?.open ?? null,
      },
      // 三个数字只在 eval 阶段真的跑过时才写；否则 null（不拿"没算"当"满分"）
      metrics: evalJson ? {
        compileSuccess: evalJson.metrics?.compileSuccess?.value ?? null,
        featureCompleteness: evalJson.metrics?.featureCompleteness?.display ?? null,
        // ★ 取 value，不是 ratio。eval-report 的完备度数值字段叫 value
        //   （原生 ratio 只在自检内部用），取错就等于把"数字"这一栏留空 ——
        //   实测表现为 pipeline.json 里 featureRatio=null 而 eval-report 里是 1，
        //   accept 却仍为 true：一个空的数字配一个通过结论，复核的人无法重算。
        featureRatio: evalJson.metrics?.featureCompleteness?.value ?? null,
        manualEdits: evalJson.metrics?.manualEdits?.value ?? null,
        blockers: evalJson.blockers ?? [],
      } : null,
      accept: Boolean(evalJson?.ok) && failed.length === 0,
    },
  };

  await writeJson(path.join(resultsDir, 'pipeline.json'), payload);
  console.log(JSON.stringify(payload, null, 2));

  return decideExitCode({ evalRan: Boolean(evalStage), accept: payload.summary.accept, failed });
}

/**
 * 流水线退出码（纯函数，P5/P6/P7 锁定）。
 *
 * ★ 曾经一律 `accept ? 0 : 1`，把"部分跑通"判成失败：
 *   accept 的定义是「八阶段全过 且 eval.ok」，只在 eval 阶段真跑过时才有意义。
 *   用 `--only doctor,scan,triage,community` 做分段集成测试时 eval 根本没跑，
 *   accept 恒 false → 4 个阶段全 pass、failed=[] 却 exit=1。
 *   集成测试/CI 会把"完全正常"读成"失败"，比不报错更坏（假红比漏报更误导人）。
 *
 * 故：跑了 eval → 用 accept 定生死；没跑 eval → 只看 failed 是否为空。
 * ★ 这不放宽标准：全量跑（不给 --only）时 eval 必在其中，走的仍是 accept 分支；
 *   而"没跑 eval"的分支依然要求 failed 为空，任何一个阶段失败照样非 0。
 */
export function decideExitCode({ evalRan, accept, failed }) {
  if (evalRan) return accept ? 0 : 1;
  return Array.isArray(failed) && failed.length === 0 ? 0 : 1;
}

/** run_pipeline 自检：只测纯函数与参数校验，不真的跑子进程。 */
/**
 * 产物新鲜度：mtime 早于本阶段开始（容 1s 时钟粒度）判为上一轮遗留。
 * 纯函数，供 P7 负向单测直接喂时间戳。
 */
export function isArtifactFresh(mtimeMs, stageStartedAtMs) {
  if (!Number.isFinite(mtimeMs) || !Number.isFinite(stageStartedAtMs)) return false;
  return mtimeMs + 1000 >= stageStartedAtMs;
}

/**
 * 归档报告是否属于本轮：报告的 generatedAt 不早于该阶段开始时间。
 * 少了这条，"上一轮 eval-report.json" 会在本轮 eval 提前崩溃时被当成本轮结论。
 */
export function isFreshProof(doc, stage) {
  const gen = Date.parse(doc?.generatedAt ?? '');
  const start = Date.parse(stage?.startedAt ?? '');
  if (!Number.isFinite(gen) || !Number.isFinite(start)) return false;
  return gen + 1000 >= start;
}

export async function runPipelineSelfTest() {
  const cases = [];
  const push = (id, name, pass, got) => cases.push({ id, name, pass, got: String(got) });

  // P1 跑了 eval 且 accept → 0
  push('P1', 'eval 跑了且 accept=true → 0',
    decideExitCode({ evalRan: true, accept: true, failed: [] }) === 0,
    decideExitCode({ evalRan: true, accept: true, failed: [] }));

  // P2 ★ 跑了 eval 但 accept=false → 1（即使 failed 为空，eval 不 ok 也不许放行）
  push('P2', 'eval 跑了但 accept=false → 1',
    decideExitCode({ evalRan: true, accept: false, failed: [] }) === 1,
    decideExitCode({ evalRan: true, accept: false, failed: [] }));

  // P3 ★ 回归：--only 分段跑、eval 未跑、全阶段 pass → 必须 0
  //    （这就是逼出这次修复的真实场景：4 阶段全 pass 却 exit=1）
  push('P3', '未跑 eval 且无失败 → 0（分段集成测试不再假红）',
    decideExitCode({ evalRan: false, accept: false, failed: [] }) === 0,
    decideExitCode({ evalRan: false, accept: false, failed: [] }));

  // P4 ★ 负向：未跑 eval 但有阶段失败 → 必须 1（修复不得放宽标准）
  push('P4', '未跑 eval 但有阶段失败 → 1（负向）',
    decideExitCode({ evalRan: false, accept: false, failed: ['doctor'] }) === 1,
    decideExitCode({ evalRan: false, accept: false, failed: ['doctor'] }));

  // P5 ★ 负向：failed 不是数组（异常输入）→ 1，不许当"无失败"放行
  push('P5', 'failed 非数组按失败处理（负向）',
    decideExitCode({ evalRan: false, accept: false, failed: null }) === 1
    && decideExitCode({ evalRan: false, accept: false, failed: undefined }) === 1,
    'null/undefined → 1');

  // P6 ★ 负向：同一结果目录的第二个 run_pipeline 必须被锁拒绝
  //    实测事故：两个进程写同一 --results，后结束者用旧快照覆盖了 pipeline.json，
  //    磁盘上出现"产物是全跑的、结论只跑了 build"的自相矛盾账本。
  {
    const os = await import('node:os');
    const fsp = await import('node:fs/promises');
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'pipeline-lock-'));
    const first = await acquireResultsLock(tmp, 'p1');
    const second = await acquireResultsLock(tmp, 'p1');
    push('P6', '结果目录互斥：第二个并发进程必须被拒绝（负向）',
      first.ok === true && second.ok === false,
      `first=${first.ok} second=${second.ok}`);
    try { unlinkSync(first.lockPath); } catch {}
    try { await fsp.rm(tmp, { recursive: true, force: true }); } catch {}
  }

  // P7 ★ 产物新鲜度：上一轮遗留的同名报告不得算本轮产物（负向）
  {
    const stageStart = Date.parse('2026-11-25T01:31:00Z');
    const staleMtime = Date.parse('2026-11-25T01:26:00Z');
    const freshMtime = Date.parse('2026-11-25T01:31:00Z');
    push('P7', '产物新鲜度：早于阶段开始的报告判为遗留（负向），本阶段新写的判为有效',
      isArtifactFresh(staleMtime, stageStart) === false
      && isArtifactFresh(freshMtime, stageStart) === true
      && isArtifactFresh(NaN, stageStart) === false,
      `stale=${isArtifactFresh(staleMtime, stageStart)} fresh=${isArtifactFresh(freshMtime, stageStart)} nan=${isArtifactFresh(NaN, stageStart)}`);
  }

  // P8 ★ 归档报告同源性：generatedAt 早于阶段开始 / 缺失时间戳都必须拒绝（负向）
  {
    const stage = { startedAt: '2026-11-25T01:31:00.000Z' };
    const stale = { generatedAt: '2026-11-25T01:26:00.000Z' };
    const fresh = { generatedAt: '2026-11-25T01:32:10.000Z' };
    push('P8', 'eval 报告同源性：旧报告/无时间戳拒绝，本轮报告接受（负向）',
      isFreshProof(stale, stage) === false
      && isFreshProof(fresh, stage) === true
      && isFreshProof({}, stage) === false
      && isFreshProof(fresh, {}) === false,
      `stale=${isFreshProof(stale, stage)} fresh=${isFreshProof(fresh, stage)} empty=${isFreshProof({}, stage)}`);
  }

  // P9 ★ 回归：外层 scan 超时必须严格大于内层 pub deps 超时。
  //   实测事故（l2_pikapika）：两者都是 180s → 外层先杀 → scan 阶段 rc=null、
  //   stdoutBytes=0，内层那条"依赖下载超时(timeout)"的结构化结论永远写不出来，
  //   项目在账本里退化成"没跑到分型"。归因错了，下一刀就会切向代码而非网络。
  {
    const scanStage = STAGES.find((s) => s.id === 'scan');
    const outerGreater = (outer, inner) =>
      Number.isFinite(outer) && Number.isFinite(inner) && outer > inner;
    push('P9', 'scan 外层超时严格大于内层 pub deps 超时（负向：两者相等即红）',
      outerGreater(scanStage?.timeoutMs, SCAN_INNER_PUB_DEPS_TIMEOUT_MS) === true
      && outerGreater(180_000, 180_000) === false,
      `outer=${scanStage?.timeoutMs} inner=${SCAN_INNER_PUB_DEPS_TIMEOUT_MS} equalCase=${outerGreater(180_000, 180_000)}`);
  }

  return cases;
}

/** 只留做账本用的字段，避免把整个 triage/build JSON 再抄一遍。 */
function summarize(j) {
  return {
    ok: j?.ok ?? null,
    schema: j?.schema ?? null,
    gateId: j?.gate?.id ?? null,
    gateOpen: j?.gate?.open ?? null,
    blockers: j?.blockers ?? null,
    error: j?.error ? (typeof j.error === 'string' ? j.error : j.error.message ?? null) : null,
  };
}

/** 猜 hap：与 verify_device 同源规则，避免两处判据漂移时验收口径不一致。 */
async function guessHap(projectDir) {
  const candidates = [
    path.join(projectDir, 'build/ohos/hap/entry-default-signed.hap'),
    path.join(projectDir, 'ohos/entry/build/default/outputs/default/entry-default-signed.hap'),
  ];
  for (const c of candidates) if (await isFile(c)) return c;
  return null;
}

await mainFn().then((code) => { process.exitCode = code; });
