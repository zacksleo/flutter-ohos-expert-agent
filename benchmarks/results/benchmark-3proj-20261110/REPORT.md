# 真实项目基准评测报告 · benchmark-3proj-20261110

> 运行日期：2026-11-10 · 运行时：Flutter 3.47.9-ohos-1.0.0（Dart 3.13.4）
> 流水线：doctor → scan → triage → patch(--write) → build(S1–S8)
> 本报告所有结论均有落盘 JSON 证据，路径见各节。

## 一、目的与结论

用 4 个真实开源 Flutter 项目（非自造对照工程）压测四阶段流水线，回答两个问题：

1. **工具链在真实工程上能不能跑通** —— 能。3 个项目走完 doctor/scan/triage，
   1 个项目（pikapika）走完接线并进入构建预检。
2. **真实工程能不能暴露自造工程盖不住的缺陷** —— 能，且暴露了 4 个，
   全部已修复并配负向单测。这是本轮最大的产出。

**终局结论**：`l2_pikapika` 在 S2b 被预检主动拦截——
工程声明 `sdk: ">=2.12.0 <3.0.0"`（Dart 2 时代）而实际运行 Dart 3.13.4，
源码使用了 Dart 3.0 已移除的 `DecoderCallback`（4 处，见 §四）。
这是**源码级不兼容**，按约定工具链不擅自改写业务代码，
S2b 在 S4 之前给出精确的 file:line 与迁移方向。检测即本工具链的正确行为。

## 二、环境事实（先说清什么不是工具链的锅）

- **git 依赖被稳定封禁**：`git ls-remote https://github.com/...` 对本机代理稳定返回 502
  （重试无效，非抖动）。`l1_ollama` / `l2_folio` / `l3_localsend` 的 `pub get`
  全部卡在 git 依赖克隆上——**环境问题，不是适配能力问题**。
- **`l2_pikapika` 依赖均为 pub 包**，是唯一能走完全链的候选。

## 三、四阶段走查结果

| 项目 | doctor | scan | triage | patch(--write) | build |
|---|---|---|---|---|---|
| l1_ollama | Gate1 open | 34 deps | 34 包分型（5 降级，0 运行时错误） | 未进入（git 依赖阻塞） | 未进入 |
| l2_folio | Gate1 open | — | — | 未进入（git 依赖阻塞） | 未进入 |
| l2_pikapika | Gate1 open | 25 deps | 25 包分型（18 T1，3 降级） | Gate3 open：骨架 + har 归集 + **bundleName 自动修复** | S1/S2 pass，**S2b 主动拦截** |
| l3_localsend | Gate1 open | 58 deps | 66 包分型（15 T1，6 降级） | 未进入（pub workspace 根+app/ 结构，git 依赖阻塞） | 未进入 |

快照（`benchmarks/snapshots/`，3/10）：

| 项目 | LOC（实测） | dart 文件 | 依赖数 | 指纹文件数 |
|---|---|---|---|---|
| l1_ollama | 9,966 | 25 | 34 | 234 |
| l2_pikapika | 28,568 | 193 | 25 | 391 |
| l3_localsend | 96,544 | 295 | 58 | 940 |

快照幂等性已验证：`pub get` 产生 `.dart_tool/` 后重跑 `--snapshot`，`sourceHash` 不变。
注：l2/l3 快照冻结于口径修订前，缺 `totalLines/codeLines` 双字段，下次重冻补齐。

## 四、本轮暴露并修复的工具链缺陷（核心产出）

### 缺陷 1：triage 护栏 fail-all，单包异常导致整轮 0 产出

- **现象**：3 个真实项目 triage 全部 `rc=3` 崩溃、0 字节产物；
  自造对照工程从未触发（联邦主包缺 ohos 子包原生面时命中 N10 断言）。
- **修复**：护栏语义不削弱（N10 仍显式检查），运行期改为**单包降级 + 整轮继续**；
  Gate2 如实保持 `open=false`（未判定项不刷绿）。
- **验证**：自检 25→29；三项目 triage 全部产出（34/25/66 包），`runtimeErrors=0`。

### 缺陷 2：`patch_ohos` 只校验不归集 har，Gate3 与 S2 契约矛盾

- **现象**：真实项目走 `flutter create . --platforms ohos` 后 `ohos/har/` 为空，
  Gate3 却写「har 为空是正常的」，S2 把 har 当硬前置 → 全链在 S2 断。
  9 轮自造工程由外部脚手架偷偷补 har，把这个洞盖住了。
- **修复**：`patch_ohos --write` 从 SDK engine 归集 `flutter.har`（模式随 release/debug 切换），
  Gate3 文案改为「S2 硬前置」，找不到 har 时关闸。
- **验证**：自检 13→16（P14–P16）；实跑 `action=copied`、7.4MB har 落位。

### 缺陷 3（P-44）：遗留 `ohos/` 的 bundleName 只有 2 段

- **现象**：pikapika 自带 `AppScope/app.json5`（`bundleName: opensource.pikapika`，2 段），
  `flutter create` 与 patch 模板都不覆盖已存在文件，非法值留到 S4 才被
  hvigor `00303038 Schema validate failed` 拦下。
- **修复**：接线阶段新增 `repairAppScopeBundleName`——尊重合法值，
  只把非法值归一为 `com.example.<名>` 并告警说明；`toBundleName` 全面兜底。
- **验证**：自检 16→20（P17–P20）；实跑 `opensource.pikapika → com.example.pikapika`，
  Gate3 全开。人工复跑原值 → 修复链路完整复现。

### 缺陷 4（P-45）：根工程 SDK 上界不被 pub get 校验，S4 才报已移除 API

- **现象**：pikapika 声明 `>=2.12.0 <3.0.0`，`pub get` 实测 rc=0（pub 只校验依赖、
  不校验根包上界），S4 编译报 `Type 'DecoderCallback' not found`（Images.dart 3 处 +
  PkzImages.dart 1 处）；控制台只有 log4js EPIPE 噪声，真实首错在
  `ohos/.hvigor/outputs/build-logs/build.log`。
- **修复**：build.mjs S2b 新增 ④——比对声明 SDK 上限与实际 Dart 版本，
  声明低于实际时判 fail（critical），文案明确「源码级不兼容、需人工迁移源码」，
  并给 `^3.0.0` 兼容 3.x 的负向用例防误报。
- **验证**：自检 15→18（B16–B18）；实跑 S2b 在 S4 之前精准拦截。

## 五、回归验证（全量自检）

| 脚本 | 断言数 | 结果 |
|---|---|---|
| doctor | 6 | 全过 |
| scan_project | 9 | 全过 |
| triage_plugins | 29（+4） | 全过 |
| patch_ohos | 20（+7） | 全过 |
| build | 18（+3） | 全过 |
| parse_errors | 8 | 全过 |
| verify_device | 11 | 全过 |
| benchmark_audit | 47 | 全过 |
| audit_ohos_plugins | 15 | 全过 |

合计 163 项断言全绿。本轮新增 14 项断言（含 5 项负向用例）。

## 六、遗留与下一步

1. **pikapika 源码迁移**（人工，非工具链职责）：`ImageProvider.load(key, DecoderCallback)`
   4 处需迁移到新签名；迁移后重跑 build 验证 S4 之后的未知错误面。
2. **git 依赖网络**：3 个项目阻塞在 502，网络恢复后重跑 precheck 即可进入接线。
3. **快照补口径**：l2/l3 重冻以补 `totalLines/codeLines`。
4. **候选清单冻结（D1）**：10 个候选仅 3 个实测 loc，`frozen=false` 待评审。
5. `benchmarks/results/benchmark-3proj-20261110/pipeline.json` 为修复前记录，
   其 triage rc=3 已过时；权威状态以各项目 `triage.json` 与本报告为准。

## 七、证据索引

- 快照：`benchmarks/snapshots/{l1_ollama,l2_pikapika,l3_localsend}.json`
- 分型：`benchmarks/results/benchmark-3proj-20261110/*/triage.json`
- 接线：`benchmarks/results/benchmark-3proj-20261110/l2_pikapika/scaffold-report.json`
- 构建：`benchmarks/results/benchmark-3proj-20261110/l2_pikapika/build.json`
- S4 原始日志：`benchmarks/_cache/l2_pikapika/ohos/.hvigor/outputs/build-logs/build.log`
- 坑位库新增：`references/pitfall-catalog.md` P-37～P-43（上批）、P-44/P-45（本批）
- 判据来源新增：`references/criteria-sources.md` P-44/P-45
