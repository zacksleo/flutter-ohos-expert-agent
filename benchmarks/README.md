# benchmarks/ — 验收基准集

> 这里是**验收分母**的存放处。整个仓库里，只有这个目录的数字会直接进验收报告。
> 所以规则比别处严：**清单不许手写，快照不许含糊，源码不进库。**

## 三个子目录

| 路径 | 内容 | 进 git？ |
|---|---|---|
| `projects.yaml` | 10 个基准项目的清单（仓库 / commit / 许可 / 规模 / 插件画像） | ✅ |
| `snapshots/<id>.json` | 每个项目的冻结指纹（commit + 源码哈希 + 期望功能清单） | ✅ |
| `results/<run-id>/` | 每一轮评测的产物（`doctor.json` / `build.json` / `verify.json` / `eval.json`） | ✅ |
| `_cache/` | 下载与解压的临时目录 | ❌（已在 `.gitignore`） |

**为什么源码不入库**：10 个项目加起来数百 MB，且都是别人的 MIT/Apache 代码，入库既臃肿又牵扯再分发边界。取而代之的是**指纹**——`snapshots/<id>.json` 里记录每个源文件的路径与 sha1，验收方 clone 上游仓库并 checkout 到同一 commit 后，重算指纹必须一致。

## 一条命令重跑

```bash
# 1. 校验清单结构（离线，秒级）
node .agents/skills/flutter-ohos-expert/scripts/benchmark_audit.mjs \
  --yaml benchmarks/projects.yaml

# 2. 冻结/刷新快照（先把固定 commit 的源码放到 _cache/<id>/，脚本不负责 clone）
#    可用 --id 只冻一个；不带 --id 则遍历清单里所有 upstream 且 40 位 SHA 的条目
node .agents/skills/flutter-ohos-expert/scripts/benchmark_audit.mjs \
  --yaml benchmarks/projects.yaml --snapshot --cache benchmarks/_cache
#    输出 coverage={candidates,frozen,skipped,complete}：只冻结了部分条目时
#    complete=false 且 nextAction 会点明分母不完整，不会显示成"全绿"

# 3. 跑评测（一条命令，七阶段全链 + 产物归档）
node .agents/skills/flutter-ohos-expert/scripts/run_pipeline.mjs \
  --project benchmarks/_cache/<id> --id <id> \
  --results benchmarks/results/<run-id> \
  --manifest benchmarks/features/<id>.json \
  --flutter-bin "$HOME/fvm/versions/nutpi/3.47.9-ohos-1.0.0/bin" \
  --sdk-home /Applications/DevEco-Studio.app/Contents/sdk
```

> 这里原先写的是"for 循环逐目录调 eval_report"。那只能**汇总**已有产物，
> 不能**重跑**流水线 —— 而验收要的是后者。`run_pipeline.mjs` 才是那个入口：
> 它按 `doctor → scan → triage → patch(--write) → build → verify → eval` 顺序执行，
> 逐阶段记 rc/耗时/闸门并归档产物，任一闸门显式关闭即停；
> 没有跑 eval 时 `summary.accept` 恒为 false（不拿"没算"当满分）。
>
> `--sdk-home` 只做环境归一（`DEVECO_SDK_HOME` + ohpm/hvigor/hdc 的 PATH），
> 判据仍由各阶段自己给，不在编排层做第二套判定。
> **工程目录不要放在 `/tmp`**（HarmonyOS PC 的 `/tmp` 不支持 `flock`，flutter 的
> SwiftPM 锁会无限重试，`pub get` 无输出挂起）。`_cache/` 在仓库内，天然可用；
> 需要独立工作区时放用户主目录（如 `~/.cache/foh-bench/<id>`）。doctor 的
> `env.project.lock` 与 build 的 `S0` 会提前拦下并给出换卷提示。

结果目录结构（`results/<run-id>/`）：

```
pipeline.json                 ← 七阶段的 rc/耗时/闸门 + 三个数字的汇总（机器可读）
REPORT.md                     ← 人读版：结论 / 环境事实 / 走查表 / 缺陷清单
<id>/{doctor,project-graph,triage,scaffold-report,build,verification-report,features,eval-report}.json
```

> 单个工程的三个数字可以**独立复算**：对 `<id>/` 目录重跑
> `eval_report.mjs --dir benchmarks/results/<run-id>/<id> --project <工程目录>`
> 即可，不需要重跑构建与设备验证。

## 扫码对照

[56 项历史断言](../docs/feature-capability-baseline.md)按工程逐条列出能力结论。运行 `node benchmarks/feature-capability-baseline.mjs` 可从归档复算，附加 `--out <文件>` 可导出 Markdown。

下表来自 `node benchmarks/issue-regressions.mjs` 的 #62 模拟用例。两次都点击扫码，分别校验回调值和设备不支持时的提示，同时检查另一种结果没有出现。

| 模拟条件 | 断言结果 | 能力结论 | 实际执行的功能 | T3 降级表现 |
|---|---|---|---|---|
| 允许调用 | PASS | 原能力可用 | 收到一次回调 `ORCHID-42` | — |
| 设备不支持 | PASS | T3 显式降级 | — | 显示「当前设备不支持扫码」，无回调 |

在功能清单的 `features[].capability` 中用相同的 `name` 标明能力，用 `mode` 区分 `original` 和 `degraded`，用 `behavior` 写明断言实际校验的结果。每条用例使用独立的 ID。查看 `eval-report.json` 中的 `capabilityOutcomes.assertions`，其中 `assertionStatus` 保留原始断言结果，`executedBehavior` 和 `degradedBehavior` 分列。上例的 `counts.original` 和 `counts.degraded` 各为 1。

## 功能清单字段（`feature-manifest@1`）

清单是**验收分母**，不是提示词。`verify_device.mjs` 只执行清单里写死的步骤，测试脚本不读业务源码、不改业务代码。

| 字段 | 作用 | 口径 |
|---|---|---|
| `homeTexts` | 应用内 E2E 探针判断「已回到首页」的文本标记 | 由 `e2e_probe.mjs` 生成的 Dart 探针读取；每页必须真实存在 |
| `home.textExists` / `home.typeExists` | 外部 uitest 探针判断首页的标记 | 由 `verify_device.mjs` 的 `classifyScreen` 读取；与 `homeTexts` 各管一个后端，不能只写一个 |
| `dismissButtons` | 首启阻断页（兼容性检查、引导页）的按钮文案 | 探针最多点 6 轮并重 dump；仍可见则整轮 SKIP；点击轨迹写入 `features.json.dismissTrail` 与 V10 evidence |
| `probeBackend` | 功能测量由谁负责：`uitest` 或 `e2e` | `uitest` 时 e2e 阶段停用、V10 保持 critical；缺省按 e2e |
| `clearAppData` | 冷启动前是否清空应用 data（`true` 才生效） | `hdc install -r` 保留 data，首启引导页/未登录态类断言第二次跑必红；声明 `true` 后 `verify_device.mjs` 在冷启动前执行 `bm clean -n <bundle> -d` 并记 V3b。只认严格布尔 `true`，拼错不静默清数据 |

步骤动作：两端都支持 `click` / `inputText` / `assert`；`back` / `restart` 仅外部 uitest 后端（应用内 E2E 不注入系统返回键与应用重启）。

- `locator` 支持 `text` / `textContains` / `type` / `position` / `coords` / `nth`，条件取交集；
  `nth` 为 0 基，用于同页多个同类控件（如登录页的两个 `TextInput`），越界返回 `null` 而不是夹到最后一个；
- `position` 取 `topLeft` / `topRight` / `bottomLeft` / `bottomRight`，
  按**窗口内相对象限**判定（多窗口下窗口原点非零，不能拿桌面绝对坐标直接比）；
- `expect` 支持 `textExists` / `textNotExists` / `textContains` / `nodeCountMin`。

选择后端的唯一依据是**该应用实测**：同一命令 `uitest dumpLayout` 后数 XComponent 内业务文本，
大于 0 走 `uitest`，等于 0 才退回应用内 E2E。不得写死「PC 读不到语义树」。
现成样例见 `benchmarks/features/l1_sidekick.json`（9 个功能点，uitest 后端，首启 Ignore 阻断页）。

## 人工修复数怎么审计（口径写死，避免自欺）

`eval_report.mjs` 用 `git status` 判定人工修复数，因此有两道前置：

1. **工程目录必须是它自己的 git 仓库**（`rev-parse --show-toplevel` == 工程目录）。
   工程被外层仓库 gitignore 时，`git -C <工程> status` 会向上取到外层仓库：
   外层干净给 0（什么都没审计到却报零），外层有改动就报出与本工程无关的文件。
   两种情况都返回 `null` 并进 blocker，**不判 0**。
2. **工具写盘必须自报**（`.flutter-ohos/provenance.json`）。没被记录且非生成物的改动
   一律算人工修复 —— 偏保守，宁可把 agent 改动误判成人改，也不反着来。

## 快照指纹怎么算（可复算，不是随手记个数）

`--snapshot` 对 `_cache/<id>/` 下每个文件取 `sha1 + 字节数`，按相对路径排序拼成清单，
再对整份清单取 `sha256` 存进 `fingerprint.sourceHash`；完整的文件级 `sha1` 列表也一并写入，
验收方 checkout 到同一 commit 后可逐文件重算比对。

- **排除**：`ohos/`、`.flutter-ohos/`、`.dart_tool/`、`build/` 等适配产物，以及
  `pubspec.lock`、`.flutter-plugins*`、`.fetch.json` 等生成物 —— 这样适配前后重跑
  同一命令，`sourceHash` 应当不变；若变了，说明上游源码被改动，需要人工归因。
- **`subdir`**：清单里 `l3_localsend` 的 Flutter 工程在 `app/` 子目录。
  指纹仍覆盖整个仓库，但行数/依赖审计落在 `app/` 上，`projectRoot` 字段记录该相对路径。
- **commit 校验**：本地 `.fetch.json` 的 commit 与 `projects.yaml` 不一致时直接拒绝冻结；
  清单写成分支名/短 SHA 也拒绝。
- **功能清单**：没做真机遍历就写 `featureChecklist.status = not-collected`，
  不从依赖名反推一份充数。

## 冻结规则（评审确认后不再变动）

1. **commit 必须是 40 位 SHA**。写 `main` / `master` 会被 `benchmark_audit.mjs` 直接判错 —— 分支会随上游漂移，两个月后重跑就不是同一份代码了。
2. **许可必须在白名单**（MIT / Apache-2.0 / BSD-2 / BSD-3）。GPL / AGPL 一律不收：验收方要分发或二次修改时会卡住。
3. **`locSource` 必须如实标注**。`measured` = clone 后逐行数的；`estimated` = 按字节量折算的。**全部为 estimated 时脚本直接报错**，因为估算误差 ±10% 会让整份报告被质疑。
4. **`countedInDenominator` 必须显式写**。自建样板不计入分母（决策点 D3），但必须写出来 —— 隐含的排除等于虚高。
5. **`triageExpect` 与 `triageActual` 分开记**。前者是冻结时的预期，后者是跑完后的事实。混在一个字段里，回看时分不清"当初以为"和"实际是"。

## 分层与配额

| 层 | 配额 | 特征 | 考察点 |
|---|---:|---|---|
| L1 轻量 | 3 | 纯 Dart 为主，≤3 个插件 | 脚手架 / Ability / 签名链路正确性 |
| L2 中等 | 4 | 4~10 个插件，含存储 / 网络 / 设备信息 | T0 换源 + T2 生成的主战场 |
| L3 重量 | 2 | 含相机 / 文件 / 定位 / 权限 / 推送 | 权限映射 + Ability 上下文 + EventChannel |
| L4 混合 | 1 | Flutter module 嵌原生宿主 | `.har` 产物链路 + `FlutterManager` 集成 |

配额写死在 `benchmark_audit.mjs` 的 `TIER_QUOTA` 里。改配额等于改验收口径，必须同步改 `docs/design-proposal.md` §7.1 与 `docs/acceptance-baseline.md` 的进度表。

## 一个必须提前说的风险

设计假设"MIT/Apache 的 10K 行级真实 Flutter 应用"足够多。**实测下来这个池子比预想的窄**：高星 Flutter 应用里 AGPL/GPL 占比不小（`spotube`、`mangayomi`、`JHenTai`、`localsend` 早期版本），另有相当一部分是 UI 模板（不到 1K 行）或纯包/工具。

所以 `projects.yaml` 的 `selectionNote` 字段必须写清每个项目"为什么是它、为什么是这个层"，而不是只填一个仓库名。被问到"这个项目凭什么进基准集"时，答案在前置审计里，不在事后解释里。

## 相关文档

- 设计方案 §7.1 / §7.2（分层依据与可复现性要求）
- `docs/design-proposal.md` 决策点 **D1**（清单由谁提出、何时冻结）与 **D3**（自建样板是否计入分母）
