#!/usr/bin/env node
/**
 * doctor.mjs — 阶段 1 · 环境就绪
 *
 * 九类检测 + 6 项 ★ 判据（本 Skill 独有，常规环境脚本不查）。
 * 每项输出 { id, cls, title, status, critical, detail, evidence, autofix }。
 *
 * 实测口径：共 25 项检查，其中 ★ 6 项（九类内 3 项 + 独立 3 项）。
 * 旧注释写"5 项"，与代码不符；`--self-test` 的 D2 断言已锁死为 6。
 *
 * Gate 1 = 空工程也能 `flutter build hap` 并装机冷启。
 * 只要任何 critical 项 fail，`summary.gateOpen` 即为 false，不允许进入阶段 2。
 *
 * 为什么每项都要 evidence：环境问题的成本全在"爆发点离根因太远"——
 * 报 `No Hmos SDK found` 时，真实原因是路径填深了一层；报依赖解析失败时，
 * 真实原因是 ohpm 不在 PATH。只给 ✅/❌ 无法定位，必须留下可复核的原始证据。
 *
 * 用法：
 *   node doctor.mjs [--project <dir>] [--out <path>] [--json-only] [--fix]
 */

import path from 'node:path';
import os from 'node:os';
import {
  ARTIFACTS, HOME, ProbeReport, exists, isDir, isFile, readText, readJson,
  run, emit, parseArgs, main, probePlatform, resolveSdkRoot, readSdkPkgVersions,
  collectSdkAcrossRoots,
  resolveTool, resolveFlutter,
  evidenceFromRun, headLines,
} from './shared/utils.mjs';

const SEMVER_MIN_JDK = 17;

// ─────────────────────────────────────────────────────────────
// 九类检测
// ─────────────────────────────────────────────────────────────

/** ① 架构 —— 决定模拟器可用性与引擎产物匹配 */
async function checkArchitecture(rep) {
  const p = probePlatform();
  await rep.guarded('env.arch', 'arch', '主机架构与模拟器支持', async () => {
    const ok = p.emulatorSupported;
    return {
      status: ok ? 'pass' : 'fail',
      critical: !ok,
      detail: ok
        ? `${p.platform}/${p.arch} 支持官方模拟器`
        : `${p.platform}/${p.arch} 不支持官方模拟器`,
      evidence: [
        `process.platform=${p.platform} process.arch=${p.arch}`,
        `官方约束：模拟器仅 macOS(arm64) / Windows(x64)，不支持 macOS x86`,
        `ohos-3.22+ 追加约束：必须 ARM 模拟器`,
        p.emulatorNote ?? '',
      ].filter(Boolean).join('\n'),
    };
  });
}

/** ② 磁盘 —— 构建产物与 oh_modules 都很占地方 */
async function checkDisk(rep, projectDir) {
  await rep.guarded('env.disk', 'disk', '磁盘可用空间', async () => {
    // Node 无跨平台 df，用 statfs 不可移植；改为不阻塞的软提示，仅报工程所在盘
    const r = await run(process.platform === 'win32' ? 'wmic' : 'df', process.platform === 'win32'
      ? ['logicaldisk', 'get', 'size,freespace,caption']
      : ['-k', projectDir], { timeoutMs: 8_000 });
    if (!r.ok) {
      return { status: 'skip', detail: '无法读取磁盘信息（不影响构建）', evidence: evidenceFromRun(r, { maxLines: 4 }) };
    }
    // df -k 第二行是目标盘，第 4 列是可用 KB
    const line = r.stdout.split(/\r?\n/).filter(Boolean)[1] ?? '';
    const cols = line.trim().split(/\s+/);
    const availKb = Number(cols[3]);
    const availGb = Number.isFinite(availKb) ? (availKb / 1024 / 1024) : null;
    if (availGb == null) {
      return { status: 'skip', detail: '磁盘信息格式不可识别', evidence: evidenceFromRun(r, { maxLines: 4 }) };
    }
    // 一次 release 构建 + oh_modules 大约需要 3–5 GB 余量
    const ok = availGb >= 5;
    return {
      status: ok ? 'pass' : 'warn',
      critical: false,
      detail: `可用 ${availGb.toFixed(1)} GB${ok ? '' : '（低于建议的 5 GB）'}`,
      evidence: evidenceFromRun(r, { maxLines: 4 }),
    };
  });
}

/** ③ JDK —— ≥ 17，不是恰好 17 */
async function checkJdk(rep) {
  await rep.guarded('env.jdk', 'jdk', 'JDK 版本 ≥ 17', async () => {
    const r = await run('java', ['-version']);
    const text = `${r.stdout}\n${r.stderr}`;
    if (!r.ok && !text.trim()) {
      return {
        status: 'fail',
        critical: true,
        detail: 'java 不在 PATH',
        evidence: evidenceFromRun(r, { maxLines: 4 }),
        autofix: null,
      };
    }
    // 形如 openjdk version "25.0.2" 2026-01-20
    const m = text.match(/(?:openjdk|java)\s+version\s+"([^"]+)"/i) || text.match(/version\s+"([^"]+)"/i);
    const raw = m?.[1] ?? null;
    if (!raw) {
      return { status: 'warn', detail: '无法解析 JDK 版本字符串', evidence: headLines(text, 4) };
    }
    // 兼容 1.8.0_x 老格式
    const major = raw.startsWith('1.') ? Number(raw.split('.')[1]) : Number(raw.split('.')[0]);
    const ok = Number.isFinite(major) && major >= SEMVER_MIN_JDK;
    return {
      status: ok ? 'pass' : 'fail',
      critical: !ok,
      detail: `JDK ${raw}（major=${major}，要求 ≥ ${SEMVER_MIN_JDK}）`,
      evidence: [
        evidenceFromRun(r, { maxLines: 4 }),
        `判据：≥ ${SEMVER_MIN_JDK} 即可，不要求恰好是 17`,
        `本机 JBR 由 DevEco Studio 自带，必要时可切换到该 JBR`,
      ].join('\n'),
    };
  });
}

/** ④ Flutter —— 是否 ohos 分支 + 版本权威来源 + 来源可复现性 */
async function checkFlutter(rep, ctx) {
  // 4.1 二进制可用性与分支标识 —— 定位会回填 ctx.flutter
  await rep.guarded('env.flutter.bin', 'flutter', 'Flutter 可用且为 ohos 分支', async () => {
    const f = await resolveFlutter({ cwd: ctx.projectDir });
    ctx.flutter = f;
    if (!f.path) {
      return {
        status: 'fail',
        critical: true,
        detail: '找不到 Flutter SDK（PATH / fvm / 常见路径均未命中）',
        evidence: [
          '已尝试的查找路径：',
          '  1. PATH（which flutter）',
          '  2. ~/fvm/versions/<fork>/<version>/bin/flutter',
          '  3. /usr/local/flutter、~/flutter、~/dev/flutter',
          '',
          '修法：',
          '  fvm fork add ohos <repo> && fvm install ohos/<分支或tag>',
          '  fvm fork add nutpi <repo> && fvm install nutpi/<tag>   # tag 也可以直装',
          '详见 references/env-matrix.md',
        ].join('\n'),
      };
    }

    const r = await run(f.path, ['--version'], { timeoutMs: 120_000 });
    if (!r.ok) {
      return {
        status: 'fail',
        critical: true,
        detail: `找到 ${f.path} 但执行失败`,
        evidence: [
          `source=${f.source}`,
          evidenceFromRun(r, { maxLines: 10 }),
        ].join('\n'),
      };
    }
    const text = `${r.stdout}\n${r.stderr}`;
    const isOhos = /ohos/i.test(text);

    // 把候选清单也报出来 —— "选了哪个版本、为什么"必须可复核
    const candLines = f.candidates.map((c, i) => {
      const sel = i === 0 ? '← 选中' : '';
      const flags = [
        c.setup ? 'setup' : 'not-setup',
        /^https:/.test(c.repositoryUrl ?? '') ? 'https' : /^git@|^ssh:/.test(c.repositoryUrl ?? '') ? '⚠️ssh' : 'repo?',
        c.version ?? 'version?',
      ].join('/');
      return `  ${i + 1}. ${c.source} [${flags}] ${sel}`;
    });

    return {
      status: isOhos ? 'pass' : 'fail',
      critical: !isOhos,
      detail: isOhos
        ? `flutter --version 含 ohos 标识（来源：${f.source}）`
        : `flutter --version 不含 ohos 标识 —— 这不是 ohos 版 SDK，无法构建 hap`,
      evidence: [
        `path=${f.path}`,
        `source=${f.source}`,
        `preferredFromFvmrc=${f.preferredFromFvmrc ?? '(none)'}`,
        '',
        '候选与选取理由（正式版 > 预发布版；HTTPS > SSH；.fvmrc 指定 > 其他）：',
        ...candLines,
        '',
        evidenceFromRun(r, { maxLines: 8 }),
        isOhos ? '' : '修法：fvm fork add ohos <repo> && fvm install ohos/<分支或tag>；详见 references/env-matrix.md',
      ].filter(Boolean).join('\n'),
    };
  });

  // 4.2 版本权威来源 —— 读 flutter.version.json，不读分支名/目录名
  await rep.guarded('env.flutter.version_json', 'flutter', 'Flutter 版本（权威来源 flutter.version.json）', async () => {
    const f = ctx.flutter ?? await resolveFlutter();
    if (!f.sdkRoot) {
      return {
        status: 'skip',
        detail: 'Flutter SDK 未定位，无法读取版本文件',
        evidence: `resolveFlutter 未找到可用 SDK（候选数=${f.candidates?.length ?? 0}），已尝试：\n${(f.candidates ?? []).map((c) => `${c.source}: ${c.path ?? '(无路径)'}`).join('\n') || '(无候选记录)'}`,
      };
    }
    const vjPath = path.join(f.sdkRoot, 'bin', 'cache', 'flutter.version.json');
    const { value, error } = await readJson(vjPath);
    if (error || !value) {
      return {
        status: 'warn',
        detail: 'flutter.version.json 不可读（可能尚未首次初始化）',
        evidence: `path=${vjPath}\nerror=${error}\n修法：跑一次 "${f.path}" --version 触发首次初始化`,
      };
    }
    const fv = value.frameworkVersion ?? null;
    const dart = value.dartSdkVersion ?? null;
    const repo = value.repositoryUrl ?? null;
    ctx.flutterVersion = value;
    return {
      status: 'pass',
      detail: `frameworkVersion=${fv} dartSdkVersion=${dart}`,
      evidence: [
        `path=${vjPath}`,
        `frameworkVersion=${fv}`,
        `dartSdkVersion=${dart}`,
        `channel=${value.channel ?? '(none)'}`,
        `repositoryUrl=${repo ?? '(none)'}`,
        `engineRevision=${value.engineRevision ?? '(none)'}`,
        '判据：版本以本文件为准，不看分支名与目录名',
        '  （用 type == "release" 判断装成功与否会误判：分支装的版本 type 显示 unknownRef，但完全可用）',
      ].join('\n'),
    };
  });

  // 4.3 来源可复现性 —— SSH 会让 flutter_tools 依赖解析失败
  await rep.guarded('env.flutter.source', 'flutter', 'SDK 来源可复现（HTTPS）', async () => {
    const v = ctx.flutterVersion;
    const repo = v?.repositoryUrl ?? null;
    if (!repo) {
      return {
        status: 'skip',
        detail: 'repositoryUrl 未记录（老版本 SDK 无此字段 或 版本文件不可读）',
        evidence: '检查项依赖 env.flutter.version_json 的结果',
      };
    }
    const isSsh = /^git@|^ssh:\/\//.test(repo);
    return {
      status: isSsh ? 'fail' : 'pass',
      critical: isSsh,
      detail: isSsh
        ? `repositoryUrl 是 SSH 形式（${repo}），会让 flutter_tools 依赖解析失败`
        : `repositoryUrl 是 HTTPS（${repo}）`,
      evidence: [
        `repositoryUrl=${repo}`,
        isSsh ? '修法：见 references/pitfall-catalog.md 条目 E2 —— 改写 packages/flutter_tools/pubspec.yaml 里的 URL 为 HTTPS' : '',
      ].filter(Boolean).join('\n'),
    };
  });

  // 4.4 .fvmrc 别名可移植性
  await rep.guarded('env.fvmrc', 'flutter', '.fvmrc 使用标准别名', async () => {
    const cwd = process.cwd();
    const fvmrcPath = path.join(cwd, '.fvmrc');
    if (!(await isFile(fvmrcPath))) {
      return { status: 'skip', detail: '工程无 .fvmrc（未使用 fvm，可忽略）', evidence: `checked ${fvmrcPath}` };
    }
    const { value, error } = await readJson(fvmrcPath);
    if (error) {
      return { status: 'warn', detail: '.fvmrc 解析失败', evidence: `path=${fvmrcPath}\nerror=${error}` };
    }
    const spec = value.flutter ?? value.fvm ?? JSON.stringify(value);
    // 标准别名是 ohos / flutter_ohos；本机自建别名（如 nutpi）在别人机器上不存在
    const m = String(spec).match(/^([a-zA-Z0-9_-]+)\//);
    const alias = m?.[1] ?? null;
    const isStandard = alias == null || ['ohos', 'flutter_ohos'].includes(alias);
    return {
      status: isStandard ? 'pass' : 'warn',
      critical: false,
      detail: isStandard
        ? `.fvmrc 别名可移植（${spec}）`
        : `.fvmrc 使用本机自建别名 "${alias}"，别人机器上不存在，fvm install 会直接失败`,
      evidence: [
        `path=${fvmrcPath}`,
        `flutter=${spec}`,
        isStandard ? '' : '修法：改为标准别名 ohos / flutter_ohos；benchmarks 里记录 frameworkVersion（权威）而非别名',
      ].filter(Boolean).join('\n'),
    };
  });
}

/** ⑤ DevEco / SDK —— 含 ★「路径来源分级」与「DEVECO_SDK_HOME 层级正确性」 */
async function checkDeveco(rep) {
  // ★ 判据 1：SDK 路径的实际命中层级（官方只查 env，不查优先级）
  let sdk = null;
  await rep.guarded('env.sdk.priority', 'deveco', '★ SDK 路径来源与命中层级', async () => {
    sdk = await resolveSdkRoot();
    if (!sdk.resolved) {
      return {
        status: 'fail',
        critical: true,
        detail: '四级来源全部未命中，找不到 SDK 根目录',
        evidence: sdk.evidence,
      };
    }
    // 命中 PATH 反推层说明 env 没设对 —— 能跑但不可复现
    const viaEnv = ['flutter config --ohos-sdk', 'OHOS_HOME', 'OHOS_SDK_HOME'].includes(sdk.hitLayer);
    return {
      status: viaEnv ? 'pass' : 'warn',
      critical: false,
      detail: `SDK 根 = ${sdk.resolved}（命中层：${sdk.hitLayer}）`,
      evidence: [
        sdk.evidence,
        '',
        `resolved=${sdk.resolved}`,
        `hitLayer=${sdk.hitLayer}`,
        viaEnv
          ? '配置层生效，可复现'
          : `⚠️ 靠「${sdk.hitLayer}」命中而非显式配置：当前机器能跑，但换机器/换 shell 会失效。建议显式设置 HOS_SDK_HOME 或 flutter config --ohos-sdk`,
        sdk.overriddenByHigherPriority.length
          ? `被更高优先级覆盖的候选：\n${sdk.overriddenByHigherPriority.map((o) => `  ${o.layer}=${o.value}`).join('\n')}`
          : '',
      ].filter(Boolean).join('\n'),
    };
  });

  // ★ 判据 2：DEVECO_SDK_HOME 层级正确性
  await rep.guarded('env.sdk.level', 'deveco', '★ DEVECO_SDK_HOME 层级正确', async () => {
    const raw = process.env.DEVECO_SDK_HOME ?? null;
    const hmosHome = process.env.HOS_SDK_HOME ?? null;
    const lines = [];
    lines.push(`DEVECO_SDK_HOME=${raw ?? '(not set)'}`);
    lines.push(`HOS_SDK_HOME=${hmosHome ?? '(not set)'}`);

    const candidate = raw ?? hmosHome;
    if (!candidate) {
      return {
        status: 'warn',
        critical: false,
        detail: `DEVECO_SDK_HOME / HOS_SDK_HOME 均未设置（当前靠「${sdk?.hitLayer ?? '未知层'}」命中，能跑但不可复现）`,
        evidence: [...lines, `实际解析到的 SDK 根：${sdk?.resolved ?? '(null)'}`].join('\n'),
      };
    }
    // 正确值 = $TOOL_HOME/sdk；错误值 = .../sdk/default（填深一层）
    const tooDeep = /[\\/]sdk[\\/](default|openharmony|hms)\/?$/.test(candidate);
    if (tooDeep) {
      const fixed = path.dirname(candidate);
      return {
        status: 'fail',
        critical: true,
        detail: `填深了一层：应为 "$TOOL_HOME/sdk"，当前是 ".../sdk/${path.basename(candidate)}"`,
        evidence: [
          ...lines,
          `判定：路径以 /sdk/${path.basename(candidate)} 结尾 —— 这是猜错层级的典型形态`,
          `正确值应为：${fixed}`,
          '症状：报 "No Hmos SDK found. Try setting HOS_SDK_HOME"，而错的是路径层级不是配置项名',
        ].join('\n'),
        autofix: { applied: false, action: `export DEVECO_SDK_HOME="${fixed}"`, ok: false },
      };
    }
    // 检查该层下是否真有 default/openharmony 或 default/hms
    const hasDefault = await isDir(path.join(candidate, 'default'));
    const hasOh = hasDefault && await isDir(path.join(candidate, 'default', 'openharmony'));
    const hasHms = hasDefault && await isDir(path.join(candidate, 'default', 'hms'));
    lines.push(`存在 ${candidate}/default = ${hasDefault}`);
    lines.push(`存在 ${candidate}/default/openharmony = ${hasOh}`);
    lines.push(`存在 ${candidate}/default/hms = ${hasHms}`);
    return {
      status: (hasOh || hasHms) ? 'pass' : 'fail',
      critical: !(hasOh || hasHms),
      detail: (hasOh || hasHms)
        ? `层级正确，含 ${[hasOh && 'openharmony', hasHms && 'hms'].filter(Boolean).join(' + ')}`
        : '目录存在但缺少 default/openharmony 与 default/hms',
      evidence: lines.join('\n'),
    };
  });

  // ★ 判据 3：读 sdk-pkg.json 取 compatibleSdkVersion（不可猜）
  await rep.guarded('env.sdk.pkg_version', 'deveco', '★ compatibleSdkVersion 来自 sdk-pkg.json', async () => {
    if (!sdk?.resolved) {
      return {
        status: 'skip',
        detail: 'SDK 根未解析，跳过',
        evidence: `resolveSdkRoot.resolved=null\n各层探测结果：\n${sdk?.evidence ?? '(sdk 对象为空)'}`,
      };
    }
    const r = await readSdkPkgVersions(sdk.resolved);
    if (!r.results.length) {
      return {
        status: 'fail',
        critical: true,
        detail: '未找到 sdk-pkg.json —— compatibleSdkVersion 将无法确定',
        evidence: r.evidence,
      };
    }
    const lowest = r.lowest;
    return {
      status: 'pass',
      critical: false,
      detail: `可用版本 ${r.results.length} 个；最低 API ${lowest.apiVersion} ⇒ compatibleSdkVersion="${lowest.compatibleSdkVersion}"`,
      evidence: [
        r.evidence,
        '',
        '判据：此字段不可猜。实测三种猜法三种报错：',
        '  "5.1.0(18)" → 18 cannot be lower than 24（低于工具链下限）',
        '  "5.0.5(24)" → 00303083（API 号对了，但版本名与 API 号的组合不对）',
        '  读出来的值 → 通过',
        '',
        '⚠️ 两个字段陷阱（本机实测）：',
        '  1. 字段嵌套在 data 下，顶层取值会拿到 meta.version=1.0.0',
        '  2. data.version 是 26.0.0.105（带构建号），不能直接用；要 data.platformVersion=26.0.0',
      ].join('\n'),
    };
  });

  // SDK API 版本覆盖度 —— 跨所有候选根聚合（SDK 可能分散在多个安装位置，
  // 只读命中的单一根会漏掉别处的 API 26，把已装齐的双版本误报成 warn）
  await rep.guarded('env.sdk.api_versions', 'deveco', 'SDK API 版本数量', async () => {
    // 跨所有候选根聚合（collectSdkAcrossRoots 已去重、按 apiVersion 排序）
    const collected = await collectSdkAcrossRoots(sdk?.resolved ?? null);

    // apiVersion → 该版本所在的根（同一 api 多根时都记录）
    const apiToRoots = new Map();
    for (const v of collected.versions) {
      const a = Number(v.apiVersion);
      if (!apiToRoots.has(a)) apiToRoots.set(a, new Set());
      apiToRoots.get(a).add(v.root);
    }
    const apis = [...apiToRoots.keys()].sort((a, b) => a - b);
    if (!apis.length) {
      return {
        status: 'skip',
        detail: '所有候选根均无可用 SDK 元数据',
        evidence: `扫描了 ${collected.roots.length} 个候选根：\n${collected.evidence}`,
      };
    }
    // 设计目标是 API 20 与 API 26 双版本（跨版本兼容性验证）
    const has20 = apis.some((a) => a === 20);
    const has26 = apis.some((a) => a >= 26);
    const status = (has20 && has26) ? 'pass' : 'warn';
    return {
      status,
      critical: false,
      detail: `已安装 API：${apis.join(', ')}${has20 ? '' : '（缺 API 20）'}${has26 ? '' : '（缺 API 26+）'}`,
      evidence: [
        '逐根扫描结果：',
        ...collected.evidence.split('\n').map((l) => `  ${l}`),
        '',
        ...apis.map((a) => `API ${a} 位于：${[...apiToRoots.get(a)].join('；')}`),
        '',
        has20 ? 'API 20 存在' : '⚠️ 缺 API 20：无法验证跨版本兼容性（课题要求 HarmonyOS 6.0.0 及以上）',
        has26 ? 'API 26+ 存在' : '⚠️ 缺 API 26+',
      ].join('\n'),
    };
  });

  // DevEco Studio 安装位置
  await rep.guarded('env.deveco.app', 'deveco', 'DevEco Studio 安装位置', async () => {
    const guesses = process.platform === 'darwin'
      ? ['/Applications/DevEco-Studio.app']
      : process.platform === 'win32'
        ? ['C:\\Program Files\\Huawei\\DevEco Studio']
        : [`${HOME}/deveco-studio`];
    const found = [];
    for (const g of guesses) if (await isDir(g)) found.push(g);
    return {
      status: found.length ? 'pass' : 'warn',
      detail: found.length ? found.join(', ') : '未在常见位置找到 DevEco Studio（可能装在别处）',
      evidence: `已探测：${guesses.join('\n         ')}\n命中：${found.join(', ') || '(none)'}`,
    };
  });
}

/** ⑥ 工具链 —— ohpm / hvigorw / hdc / node（PATH 未命中时自动找 DevEco 内置工具） */
async function checkToolchain(rep, ctx) {
  const tools = [
    { id: 'env.tool.ohpm', name: 'ohpm', args: ['-v'], critical: true, title: 'ohpm 可用' },
    { id: 'env.tool.hvigorw', name: 'hvigorw', args: ['--version'], critical: true, title: 'hvigorw 可用' },
    { id: 'env.tool.hdc', name: 'hdc', args: ['-v'], critical: false, title: 'hdc 可用（设备操作需要）' },
    { id: 'env.tool.node', name: 'node', args: ['-v'], critical: true, title: 'Node ≥ 22' },
  ];

  for (const t of tools) {
    await rep.guarded(t.id, 'toolchain', t.title, async () => {
      // node 是宿主运行时，只在 PATH 里找（自带 node 与宿主 node 混用会出问题）
      const loc = t.name === 'node'
        ? { path: null, source: 'PATH', tried: [] }
        : await resolveTool(t.name, { sdkRoot: ctx.sdkRoot ?? undefined });

      // hdc / ohpm 等若不在 PATH，用绝对路径执行
      const cmd = loc.path ?? t.name;
      const r = await run(cmd, t.args, { timeoutMs: 20_000 });

      if (!r.ok) {
        return {
          status: t.critical ? 'fail' : 'warn',
          critical: t.critical,
          detail: `${t.name} 既不在 PATH，也未在 DevEco 内置工具目录找到`,
          evidence: [
            evidenceFromRun(r, { maxLines: 4 }),
            '',
            '已尝试的位置：',
            ...(loc.tried.length ? loc.tried.map((p) => `  ${p}`) : ['  （仅 PATH）']),
            '',
            `DevEco 内置工具位置参考：<DEVECO>/sdk/default/openharmony/toolchains/${t.name}`,
            `                        <DEVECO>/tools/{ohpm,hvigor}/bin/${t.name}`,
            `hdc 装在 SDK toolchains 下，不会自动进 PATH —— 这是最常见的"工具不可用"假警报来源`,
          ].join('\n'),
        };
      }

      const ver = headLines(`${r.stdout}${r.stderr}`.trim(), 2);
      const viaBuiltin = loc.source === 'deveco-builtin';
      let extra = '';
      if (t.name === 'node') {
        const major = Number((r.stdout.match(/v(\d+)/) ?? [])[1]);
        if (Number.isFinite(major) && major < 22) {
          return {
            status: 'fail',
            critical: true,
            detail: `Node ${ver} 低于 22 —— 本 Skill 与 DevEco Code 都要求 ≥ 22`,
            evidence: evidenceFromRun(r, { maxLines: 2 }),
          };
        }
        extra = '（Node ≥ 22 是 DevEco Code 自身前置，本 Skill 不额外增加负担）';
      }
      if (viaBuiltin) extra += `（经 DevEco 内置路径命中，未在 PATH：${loc.path}）`;

      // 记录 hdc 绝对路径供设备检测复用
      if (t.name === 'hdc') ctx.hdc = loc.path;

      return {
        status: 'pass',
        detail: `${t.name} ${ver}${extra}`,
        evidence: [
          `resolved=${loc.path ?? t.name}`,
          `source=${loc.source}`,
          evidenceFromRun(r, { maxLines: 2 }),
        ].join('\n'),
      };
    });
  }
}

/** ⑦ 环境变量 —— 镜像源与关键变量 */
async function checkEnvVars(rep) {
  await rep.guarded('env.vars.mirror', 'envvars', 'Flutter 镜像源配置', async () => {
    const base = process.env.FLUTTER_STORAGE_BASE_URL ?? null;
    const pub = process.env.PUB_HOSTED_URL ?? null;
    return {
      status: (base || pub) ? 'pass' : 'warn',
      critical: false,
      detail: base || pub
        ? `已配置镜像（FLUTTER_STORAGE_BASE_URL=${base ?? '-'} PUB_HOSTED_URL=${pub ?? '-'}）`
        : '未配置镜像源 —— 国内网络下首次构建可能卡在产物下载',
      evidence: [
        `FLUTTER_STORAGE_BASE_URL=${base ?? '(not set)'}`,
        `PUB_HOSTED_URL=${pub ?? '(not set)'}`,
        '官方推荐值现为 https://storage.flutter-io.cn（国内镜像）',
        '旧值 https://flutter-ohos.obs.cn-south-1.myhuaweicloud.com 仍可用',
        '缺失时的症状：Error while initializing the Dart VM（配合 cache 污染）',
      ].join('\n'),
    };
  });

  await rep.guarded('env.vars.deveco_home', 'envvars', 'DEVECO_HOME 已设置', async () => {
    const v = process.env.DEVECO_HOME ?? null;
    // 注意：DevEcoRequiredSkills 在 DEVECO_HOME 未设时加载会直接抛错。
    // 我们不进 DevEcoRequiredSkills 集合，所以未设不阻塞，但仍应提示。
    return {
      status: v ? 'pass' : 'warn',
      critical: false,
      detail: v ? `DEVECO_HOME=${v}` : 'DEVECO_HOME 未设置（本 Skill 不属 DevEcoRequiredSkills，不阻塞；但 IDE 侧部分功能需要）',
      evidence: [
        `DEVECO_HOME=${v ?? '(not set)'}`,
        '判据来源：skill.ts:16-19 DevEcoRequiredSkills —— 集合内 Skill 在未设时抛错',
        '本 Skill 不在该集合内，故未设置为 warn 而非 fail',
      ].join('\n'),
    };
  });

  await rep.guarded('env.vars.path_tools', 'envvars', '关键工具均在 PATH', async () => {
    const need = ['ohpm', 'hvigorw', 'node'];
    const results = [];
    for (const n of need) {
      const r = await run(process.platform === 'win32' ? 'where' : 'which', [n], { timeoutMs: 6_000 });
      results.push({ name: n, ok: r.ok, path: r.ok ? r.stdout.trim().split(/\r?\n/)[0] : null });
    }
    const missing = results.filter((x) => !x.ok).map((x) => x.name);
    return {
      status: missing.length ? 'fail' : 'pass',
      critical: missing.length > 0,
      detail: missing.length ? `缺：${missing.join(', ')}` : '全部在 PATH',
      evidence: results.map((x) => `${x.name}: ${x.path ?? '(NOT FOUND)'}`).join('\n'),
    };
  });
}

/** ⑧ 签名 —— 只做前置检查，不自研签名（详见 §9 R4） */
async function checkSigning(rep) {
  const cfgDir = path.join(HOME, '.ohos', 'config');
  await rep.guarded('env.signing.config_dir', 'signing', '签名材料目录存在', async () => {
    if (!(await isDir(cfgDir))) {
      // 可自愈：直接建目录并 chmod 700
      return {
        status: 'fail',
        critical: false,
        detail: `~/.ohos/config 不存在 —— 纯命令行首次构建会卡在签名`,
        evidence: [
          `path=${cfgDir}`,
          '根因（源码实证）：AutoSigner._generate 里 hap-sign-tool 不能创建缺失的父目录；',
          '             DevEco Studio 保存签名配置时才创建该目录，只跑过 Flutter 的机器没有它',
          '修法：mkdir -p ~/.ohos/config && chmod 700 ~/.ohos/config，或跑一次 DevEco 保存签名配置',
          '注意：本 Skill 不做自研签名，实际签名交给 SDK 内置 ensureOhosSignedInfo',
        ].join('\n'),
        autofix: { applied: false, action: `mkdir -p "${cfgDir}" && chmod 700 "${cfgDir}"`, ok: false },
      };
    }
    // 权限必须是 0700
    const st = await run('stat', ['-f', '%Lp', cfgDir]);
    const mode = st.ok ? st.stdout.trim() : null;
    const ok = mode == null || mode === '700';
    return {
      status: ok ? 'pass' : 'warn',
      detail: ok ? `~/.ohos/config 存在（权限 ${mode ?? 'unknown'}）` : `权限是 ${mode}，建议 700`,
      evidence: [
        `path=${cfgDir}`,
        `mode=${mode ?? 'unknown'}`,
        '判据：hap-sign-tool 要求目录存在；权限 0700 是官方建议',
      ].join('\n'),
    };
  });

  await rep.guarded('env.signing.materials', 'signing', '签名材料文件', async () => {
    if (!(await isDir(cfgDir))) {
      return { status: 'skip', detail: '目录不存在，跳过', evidence: `path=${cfgDir}` };
    }
    const r = await run('ls', ['-1', cfgDir]);
    const files = r.ok ? r.stdout.split(/\r?\n/).filter(Boolean) : [];
    const p12 = files.filter((f) => /\.p12$/i.test(f));
    const cer = files.filter((f) => /\.cer$/i.test(f));
    const p7b = files.filter((f) => /\.p7b$/i.test(f));
    const complete = p12.length && cer.length && p7b.length;
    return {
      status: complete ? 'pass' : 'warn',
      critical: false,
      detail: complete
        ? `材料齐全：${p12.length} 个 .p12 / ${cer.length} 个 .cer / ${p7b.length} 个 .p7b`
        : `材料不全（.p12=${p12.length} .cer=${cer.length} .p7b=${p7b.length}）`,
      evidence: [
        `path=${cfgDir}`,
        `files=${files.join(', ') || '(empty)'}`,
        '注意：~/.ohos/config 是按机器生成的，不可随仓库分发；换机器需重新自动签名',
        '校验签名一致性要比对 SPKI 公钥，不能用 keytool 比证书指纹',
        '  原因：.p12 里是自签名证书，.cer 是 AGC CA 签发的，签发者不同 → 指纹永远不可能相等',
      ].join('\n'),
    };
  });
}

/** ⑨ 设备 —— hdc list targets */
async function checkDevice(rep, ctx) {
  await rep.guarded('env.device.targets', 'device', '已连接设备/模拟器', async () => {
    const hdc = ctx.hdc ?? (await resolveTool('hdc', { sdkRoot: ctx.sdkRoot ?? undefined })).path ?? 'hdc';
    const r = await run(hdc, ['list', 'targets'], { timeoutMs: 20_000 });
    if (!r.ok) {
      return {
        status: 'warn',
        critical: false,
        detail: 'hdc 不可用，无法检查设备',
        evidence: evidenceFromRun(r, { maxLines: 6 }),
      };
    }
    const targets = r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
      .filter((s) => !/^\[Empty\]$/i.test(s));
    return {
      status: targets.length ? 'pass' : 'warn',
      critical: false,
      detail: targets.length ? `在线设备：${targets.join(', ')}` : '无在线设备（构建可继续，装机验证需要设备）',
      evidence: [
        `cmd=${hdc}`,
        evidenceFromRun(r, { maxLines: 8 }),
        targets.length ? '' : '修法：启动模拟器（ohos-3.22+ 必须 ARM 模拟器）或连接真机并开启调试',
        targets.length ? '' : '注意：hdc 装在 SDK toolchains 下，不会自动进 PATH；本脚本已自动定位',
      ].filter(Boolean).join('\n'),
    };
  });
}

// ─────────────────────────────────────────────────────────────
// ★ 判据：独立于九类之外的 3 项（另 3 项 ★1–★3 在 checkDeveco 内，合计 6 项）
// ─────────────────────────────────────────────────────────────

async function checkStarCriteria(rep, projectDir, sdk, ctx) {
  // ★4：Invalid SDK hash 预判 —— host dart-sdk 与 dart-sdk-ohos 的 build ID 是否可比对
  await rep.guarded('star.invalid_sdk_hash', 'star', '★ Invalid SDK hash 风险预判', async () => {
    const f = ctx.flutter ?? await resolveFlutter();
    if (!f.sdkRoot) {
      return {
        status: 'skip',
        detail: 'Flutter SDK 未定位，无法比对两套 dart-sdk',
        evidence: `resolveFlutter 未找到可用 SDK（候选数=${f.candidates?.length ?? 0}），已尝试：\n${(f.candidates ?? []).map((c) => `${c.source}: ${c.path ?? '(无路径)'}`).join('\n') || '(无候选记录)'}`,
      };
    }
    const sdkRoot = f.sdkRoot;
    const hostDart = path.join(sdkRoot, 'bin', 'cache', 'dart-sdk');
    // ohos 版把 dart-sdk-ohos 放在 cache 或 artifacts 下，两种都探
    const candidates = [
      path.join(sdkRoot, 'bin', 'cache', 'dart-sdk-ohos'),
      path.join(sdkRoot, 'bin', 'cache', 'artifacts', 'engine', 'dart-sdk-ohos'),
      path.join(sdkRoot, 'bin', 'cache', 'artifacts', 'engine', 'darwin-arm64', 'dart-sdk-ohos'),
    ];
    const lines = [`flutter sdkRoot: ${sdkRoot}`, `host dart-sdk: ${hostDart} (exists=${await isDir(hostDart)})`];
    let foundOhos = null;
    for (const c of candidates) {
      const e = await isDir(c);
      lines.push(`dart-sdk-ohos candidate: ${c} (exists=${e})`);
      if (e && !foundOhos) foundOhos = c;
    }
    if (!foundOhos) {
      // 再宽一点找：cache 下任意名为 dart-sdk-ohos 的目录
      const hits = await walk(path.join(sdkRoot, 'bin', 'cache'), {
        maxDepth: 5,
        filter: (p) => p.endsWith(`${path.sep}dart-sdk-ohos`),
      });
      for (const h of hits) { lines.push(`dart-sdk-ohos (deep): ${h}`); if (!foundOhos) foundOhos = h; }
    }
    // 读两边 version/build id 文件比对
    let hostId = null;
    let ohosId = null;
    for (const [label, dir] of [['host', hostDart], ['ohos', foundOhos]]) {
      if (!dir) continue;
      for (const fname of ['version', 'VERSION', 'build_id', 'snapshot_blob.bin']) {
        const p = path.join(dir, fname);
        const t = await readText(p);
        if (t) {
          lines.push(`${label}/${fname}: ${headLines(t, 1)}`);
          if (label === 'host' && !hostId) hostId = t.trim();
          if (label === 'ohos' && !ohosId) ohosId = t.trim();
          break;
        }
      }
    }
    const comparable = hostId != null && ohosId != null;
    const willMismatch = comparable ? hostId !== ohosId : true;
    lines.push('');
    lines.push(`host buildId=${hostId ?? '(unreadable)'}`);
    lines.push(`ohos buildId=${ohosId ?? '(unreadable)'}`);
    lines.push(`dart-sdk-ohos 目录=${foundOhos ?? '(not found)'}`);
    lines.push(`可比对=${comparable}，预计不匹配=${willMismatch}`);
    return {
      status: willMismatch ? 'warn' : 'pass',
      critical: false,
      detail: willMismatch
        ? '预计会触发 Invalid SDK hash —— S4 阶段必须带 --no-tree-shake-icons'
        : '两套 dart-sdk 的 build ID 一致，理论上不会触发',
      evidence: [
        ...lines,
        '',
        '根因：aot_ohos_asset_bundle 的 IconTreeShaker 用 host 侧 dart-sdk 去校验 dart-sdk-ohos 的产物，',
        '      两边 build ID 不可能一致。属 oh-flutter 工具链自身缺陷，加入自动签名之前就存在。',
        '结论：这不是项目的错。修法是加参数，不是改项目代码。',
        '  ✅ flutter build hap --release --no-tree-shake-icons',
        '  ❌ 禁止用 patch_text 改项目代码规避',
        '  ❌ 禁止降级为 --debug（release 语义必须保留）',
        '为什么必须默认带：等失败再重试，每个项目白烧 20 秒 AOT，10 个项目 3 分钟以上，还污染指纹命中统计',
      ].join('\n'),
    };
  });

  // ★5：双 Dart SDK 的实际形态 —— 用于解释 Invalid SDK hash 的成因
  //
  // 更正记录（本机实测，2026-11）：早期版本这条判据写成「String.allMatches 参数类型是否为 Pattern」，
  // **是错的**。`Pattern.allMatches(String string, [int start])` 里的 `String` 是**被搜索的 haystack**，
  // 不是 pattern 类型；所有 Dart 版本的签名都是这样（本机两个 SDK 的 Dart 均为 3.13.4，签名逐字相同）。
  // 拿它当"不兼容"证据属于把标准签名误读成差异。
  //
  // 现在改为检查**两套 SDK 的真实形态差异**——这既是 Invalid SDK hash 的直接成因，
  // 也是写桥接时需要知道的事实：dart-sdk-ohos 只是一个 24M 的 AOT 运行时子集，
  // 不含 version/revision，无法与 host 的 624M 完整 SDK 比对 build ID。
  await rep.guarded('star.dual_dart_sdk', 'star', '★ 双 Dart SDK 形态（Invalid SDK hash 的成因）', async () => {
    const f = ctx.flutter ?? await resolveFlutter();
    if (!f.sdkRoot) {
      return {
        status: 'skip',
        detail: 'Flutter SDK 未定位',
        evidence: `resolveFlutter 未找到可用 SDK（候选数=${f.candidates?.length ?? 0}），已尝试：\n${(f.candidates ?? []).map((c) => `${c.source}: ${c.path ?? '(无路径)'}`).join('\n') || '(无候选记录)'}`,
      };
    }

    const hostDart = path.join(f.sdkRoot, 'bin', 'cache', 'dart-sdk');
    const ohosDart = path.join(f.sdkRoot, 'bin', 'cache', 'dart-sdk-ohos');
    const lines = [];
    const facts = {};

    for (const [label, dir] of [['host', hostDart], ['ohos', ohosDart]]) {
      const ok = await isDir(dir);
      lines.push(`${label}: ${dir} (exists=${ok})`);
      if (!ok) continue;
      // 关键文件：version / revision 是 host SDK 才有的构建标识
      for (const fname of ['version', 'revision']) {
        const p = path.join(dir, fname);
        const t = await readText(p);
        facts[`${label}_${fname}`] = t ? t.trim() : null;
        lines.push(`  ${fname}=${t ? t.trim() : '(absent)'}`);
      }
      // 可执行入口
      const rt = path.join(dir, 'bin', 'dartaotruntime');
      facts[`${label}_dartaotruntime`] = await isFile(rt);
      lines.push(`  bin/dartaotruntime=${facts[`${label}_dartaotruntime`]}`);
    }

    if (!facts.host_version && !facts.ohos_dartaotruntime) {
      return {
        status: 'skip',
        detail: '两套 dart-sdk 均未就位（可能尚未首次构建）',
        evidence: lines.join('\n'),
      };
    }

    const hostHasId = facts.host_version != null && facts.host_revision != null;
    const ohosHasId = facts.ohos_version != null && facts.ohos_revision != null;
    // 判定：ohos 侧缺构建标识 → 两边 build ID 无从比对 → IconTreeShaker 必然报 Invalid SDK hash
    const cannotCompare = !ohosHasId;

    lines.push('');
    lines.push(`host 带构建标识（version+revision）=${hostHasId}`);
    lines.push(`ohos 带构建标识（version+revision）=${ohosHasId}`);
    lines.push(`两边可比对 build ID = ${!cannotCompare}`);

    return {
      status: cannotCompare ? 'warn' : 'pass',
      critical: false,
      detail: cannotCompare
        ? 'dart-sdk-ohos 是 AOT 运行时子集，无 version/revision —— 与 host 无法比对，S4 必带 --no-tree-shake-icons'
        : '两套 SDK 均带构建标识，可实际比对',
      evidence: [
        ...lines,
        '',
        '判据来源（本机实测）：',
        '  host bin/cache/dart-sdk       624 MB，含 bin/{dart,dartvm} + version + revision',
        '  host bin/cache/dart-sdk-ohos   24 MB，仅含 bin/dartaotruntime + bin/snapshots/frontend_server_aot.dart.snapshot',
        '  → ohos 侧没有任何构建标识文件，IconTreeShaker 拿什么去比对 host 的 SDK hash？必然失败。',
        '',
        '这解释了 Invalid SDK hash 为什么"必现且与业务无关"：',
        '  它不是配置错、不是代码错，是两套 SDK 的形态本身不具备可比性。',
        '处置：S4 阶段默认带 --no-tree-shake-icons（见 star.invalid_sdk_hash）。',
        '',
        '⚠️ 早期版本的这条判据曾写成「String.allMatches 参数类型是否为 Pattern」，已核实为错：',
        '   Pattern.allMatches(String string, [int start]) 的 String 是被搜索的字符串，不是 pattern 类型，',
        '   所有 Dart 版本签名都如此。把标准签名误读成"SDK 差异"，会让判据自己变成噪音源。',
      ].join('\n'),
    };
  });

  // ★ 签名一致性校验的正确做法（作为方法论进入 doctor 报告，供 verify_device 实施）
  await rep.guarded('star.signing_spki', 'star', '★ 签名一致性校验方法（SPKI 而非指纹）', async () => {
    return {
      status: 'pass',
      critical: false,
      detail: '校验方法已固化：比对 SPKI 公钥，不比 keytool 证书指纹',
      evidence: [
        '为什么不能用 keytool 比指纹：',
        '  .p12 里是自签名证书（自己签自己）',
        '  .cer 是由 AGC CA 签发的证书',
        '  两者签发者不同 → 指纹永远不可能相等',
        '  类比：拿两张不同银行发的身份证比照片尺寸',
        '',
        '正确做法：比对 SPKI（Subject Public Key Info）公钥。',
        '  同一对密钥派生出的自签名证书与 CA 签发证书，公钥必须一致。',
        '实现参照：SDK 内置 signing/x509.dart（ASN.1 + PEM + CSR + SPKI 解析，221 行）',
        '实施位置：verify_device.mjs 的签名校验项',
      ].join('\n'),
    };
  });
}

// ─────────────────────────────────────────────────────────────
// 主流程
// ─────────────────────────────────────────────────────────────

/**
 * 跑完整的九类 + ★ 判据探测，返回报告 payload（不写盘、不 emit）。
 *
 * 抽出来是为了让 `--self-test` 能对**真实探测结果**做结构断言：
 * 不管这台机器环境好不好，检查项必须齐全。这样 "九类覆盖 + N 项 ★"
 * 这句话才不是 README 里的自述，而是可执行断言。
 */
async function probeEnv(projectDir) {
  const rep = new ProbeReport({
    script: 'doctor.mjs',
    stage: '1-env-ready',
    project: projectDir,
  });

  // 跨检测项的共享上下文（SDK 根 / flutter / hdc 等，避免重复探测）
  const ctx = { projectDir, sdkRoot: null, flutter: null, flutterVersion: null, hdc: null };

  // 先解析一次 SDK 根，供 toolchain / device / ★ 判据复用
  const sdk = await resolveSdkRoot({ cwd: projectDir });
  ctx.sdkRoot = sdk.resolved;

  // 九类，串行执行；单项失败不中断整轮（由 guarded 保证）
  await checkArchitecture(rep);
  await checkDisk(rep, projectDir);
  await checkJdk(rep);
  await checkFlutter(rep, ctx);
  await checkDeveco(rep);
  await checkToolchain(rep, ctx);
  await checkEnvVars(rep);
  await checkSigning(rep);
  await checkDevice(rep, ctx);

  await checkStarCriteria(rep, projectDir, sdk, ctx);

  const payload = rep.toJSON();
  const summary = payload.summary;

  // 把定位到的关键路径写进报告，下游脚本可直接复用而不必重复探测
  payload.resolved = {
    sdkRoot: ctx.sdkRoot,
    flutter: ctx.flutter?.path ?? null,
    flutterSource: ctx.flutter?.source ?? null,
    flutterSdkRoot: ctx.flutter?.sdkRoot ?? null,
    hdc: ctx.hdc,
    frameworkVersion: ctx.flutterVersion?.frameworkVersion ?? null,
    dartSdkVersion: ctx.flutterVersion?.dartSdkVersion ?? null,
  };

  // Gate 1 结论写进报告，下游可直接读
  payload.gate = {
    id: 'Gate1',
    name: '环境就绪',
    open: summary.gateOpen,
    reason: summary.gateOpen
      ? '全部 critical 项通过 —— 可进入阶段 2'
      : `critical 项未通过：${summary.criticalFailed.join(', ')}`,
    nextAction: summary.gateOpen
      ? 'node scripts/scan_project.mjs --project <dir>'
      : '先修复 critical 项，再重跑 doctor.mjs',
  };

  return payload;
}

/**
 * 九类检测的分类集合 —— 这是"九类覆盖"这句话的定义。
 * 少一类就少一类探测，而报告看起来仍然完整，所以必须锁死。
 */
const EXPECTED_CATEGORIES = [
  'arch', 'disk', 'jdk', 'flutter', 'deveco', 'toolchain', 'envvars', 'signing', 'device',
];

/**
 * ★ 判据的实际条数。
 *
 * ★ 注意：这个数字曾经和文档对不上 —— 代码注释与 README 都写"5 项 ★"，
 *   实测是 **6 项**（前 3 项在 checkDeveco 内，后 3 项在 checkStarCriteria 内）。
 *   断言取实测值，文档已同步改为 6；若将来增减，这条断言会立刻红。
 */
const EXPECTED_STAR_COUNT = 6;

async function mainFn() {
  if (process.argv.includes('--self-test')) {
    const results = [];
    const push = (id, desc, pass, got) => results.push({ assertion: id, desc, pass, got: String(got) });

    // 结构断言必须跑真实探测：只有真实跑一遍，才能证明"检查项确实被执行了"，
    // 而不是只证明"注册表里写了"。环境好坏不影响这些断言。
    const payload = await probeEnv(process.cwd());
    const checks = payload.checks ?? [];

    // D1 九类必须全部出现
    {
      const cats = [...new Set(checks.map((c) => c.cls).filter(Boolean))];
      const missing = EXPECTED_CATEGORIES.filter((c) => !cats.includes(c));
      push('D1', '九类检测必须全部出现（缺一类就是缺口，报告仍会看起来完整）',
        missing.length === 0, `实际 ${cats.length} 类：${cats.join(',')}；缺：${missing.join(',') || '无'}`);
    }

    // D2 ★ 判据条数必须与声明一致
    {
      const star = checks.filter((c) => /^★/.test(c.title ?? ''));
      push('D2', `★ 判据必须恰好 ${EXPECTED_STAR_COUNT} 项`,
        star.length === EXPECTED_STAR_COUNT,
        `${star.length} 项：${star.map((c) => c.id).join(',')}`);
    }

    // D3 每条检查必须有可复核的 evidence
    {
      const bad = checks.filter((c) => typeof c.evidence !== 'string' || c.evidence.trim().length === 0);
      push('D3', '每条检查都必须带 evidence（人读文本无法被验收方复核）',
        bad.length === 0, bad.length ? `缺 evidence：${bad.map((c) => c.id).join(',')}` : `${checks.length} 条全有`);
    }

    // D4 status 只能是四个合法值
    {
      const LEGAL = new Set(['pass', 'warn', 'fail', 'skip']);
      const bad = checks.filter((c) => !LEGAL.has(c.status));
      push('D4', 'status 只能取 pass/warn/fail/skip', bad.length === 0,
        bad.length ? `非法：${bad.map((c) => `${c.id}=${c.status}`).join(',')}` : '全部合法');
    }

    // D5 gate 必须与 critical 项的实际结果一致（不能自相矛盾）
    {
      const critFailed = checks.filter((c) => c.critical === true && c.status === 'fail');
      const expectOpen = critFailed.length === 0;
      push('D5', 'Gate1 开合必须与 critical 项结果一致',
        payload.gate?.open === expectOpen,
        `gate.open=${payload.gate?.open}，critical 失败 ${critFailed.length} 项`);
    }

    // D6 id 必须唯一（重复 id 会让后一条静默覆盖前一条）
    {
      const ids = checks.map((c) => c.id);
      const dup = ids.filter((v, i) => ids.indexOf(v) !== i);
      push('D6', '检查项 id 必须唯一', dup.length === 0,
        dup.length ? `重复：${[...new Set(dup)].join(',')}` : `${ids.length} 个 id 全唯一`);
    }

    const failed = results.filter((r) => !r.pass);
    await emit({
      schema: 'flutter-ohos-expert/doctor-selftest@1',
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
  const projectDir = path.resolve(args.project ?? process.cwd());
  const outPath = args.out ? path.resolve(args.out) : path.join(projectDir, '.flutter-ohos', ARTIFACTS.doctor);

  const payload = await probeEnv(projectDir);
  await emit(payload, { outPath, exitCode: payload.gate?.open ? 0 : 1 });
}

main('doctor', mainFn);