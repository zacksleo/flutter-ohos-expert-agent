# 工具链 E2E 对照压测（9 轮）

> **这一组不计入验收分母。** `countedInAcceptanceDenominator: false`。
> `benchmarks/projects.yaml` 冻结的 10 个基准项目才是课题验收的分母；
> 这里是 9 个自造的插件对照工程（`fp_compare` … `fp_compare9`），用途是
> **验证判定链本身**、暴露第三方适配包缺陷、并把实测结论转成判据。
> 把这两组数字混起来，等于用自己搭的靶子给自己打高分。

## 三条指标在这里怎么读

| 指标 | 本组口径 | 结果 |
|---|---|---|
| 编译成功率 | 单项目五步全链（pub get → build → 签名 → install → 冷启） | **9 / 9 为 true** |
| 功能完备度 | `features.json` 逐条 API 结果，`SKIP` 剔出分母 | 75.0% – 100.0%，均值 90.74% |
| 人工修复数 | `git status` + `provenance.json` 快照对比 | 仅 1 轮可计算（=1），其余 8 轮 **无法计算** |

九轮 `conclusion` **全部是 `reject`**。这不是失败，是设计：对照测试的目的是把插件缺陷逼出来，
不是刷绿。V9 因真实 FAIL 拉红、功能完备度掉到 75%，都是正确行为。

## 逐轮结果

| 工程 | 五步全链 | 功能完备度 | 人工修复 | 主要 blocker |
|---|---|---|---|---|
| `fp_compare` | ✓ | 100.0% | 1 | 无 provenance 记录，报告文件按保守口径计入人工修复 |
| `fp_compare2` | ✓ | 81.0% | 无法计算 | 设备闸门、非 git 仓库 |
| `fp_compare3` | ✓ | 76.9% | 无法计算 | `camera_ohos` 两处挂起缺陷 |
| `fp_compare4` | ✓ | 100.0% | 无法计算 | 非 git 仓库 |
| `fp_compare5` | ✓ | 95.2% | 无法计算 | 1 项能力缺失 |
| `fp_compare6` | ✓ | 100.0% | 无法计算 | 非 git 仓库 |
| `fp_compare7` | ✓ | 75.0% | 无法计算 | 4 条传感器流静默挂起 + V9 |
| `fp_compare8` | ✓ | 94.4% | 无法计算 | `readAll` 键名截断 + V9 |
| `fp_compare9` | ✓ | 94.1% | 无法计算 | `saver_gallery` 空字节假成功 + V9 |

完整机器可读版本见 `summary.json`，逐轮原始证据见各 `fp_compare*/` 子目录。

## 一处证据采集缺陷与修法（本轮实测新增）

第 7/8/9 轮的 `build.json` 是 `--only S2b` 增量运行写出的快照：
`summary.total=1`、`hapArtifacts=[]`、`gate.reason` 写着「产物未签名」，
但同目录的 `verification-report.json` 里 V3 安装、V5 冷启都是 pass，
磁盘上 `entry-default-signed.hap` 也确实存在（约 22MB）。
按原判据，C2/C3 会把这三次**成功的构建误判成失败**（假阴性）。

三条独立证据一致后才动手：

1. `build-artifacts.json`（完整构建时由 `build.mjs` 写出）里有 `hapArtifacts[].signed = true`；
2. V3「已安装」、V5「冷启不崩溃」均为 pass；
3. 磁盘上的 signed hap 文件真实存在。

修法是 `eval_report.mjs` 新增 `resolveHapArtifacts()`：**优先读 `build.json`，为空才回退
`build-artifacts.json`，并把证据来源写进 C2/C3 的 detail**。这不是放宽判据 —— 两处清单都为空
时仍判链路未走完（负向断言 E14）。新增 E13/E14/E15 三条自检，含一个负向单测。

> 根因在临时脚手架把 `--only` 运行的结果覆盖写到了 `build.json`，属于采集侧问题，
> 不在交付物内。此处保留原始快照并补入完整产物清单，不改写历史证据。

## 复核

```bash
node .agents/skills/flutter-ohos-expert/scripts/eval_report.mjs --self-test
node .agents/skills/flutter-ohos-expert/scripts/eval_report.mjs \
  --dir benchmarks/results/toolchain-e2e-20261110/fp_compare9 \
  --project <对应的工程目录>
```

每份 `eval-report.json` 的 `metrics.*.source` 都指向具体文件与字段；
`reproduce` 字段给出从头重跑的完整命令链。算不出来的数字一律显示「无法计算」，不补 0。
