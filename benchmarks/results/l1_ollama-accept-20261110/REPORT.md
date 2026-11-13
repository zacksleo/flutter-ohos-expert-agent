# l1_ollama 首个 accept · l1_ollama-accept-20261110

> 运行日期：2026-11-10 · 运行时：Flutter 3.47.9-ohos-1.0.0（Dart 3.13.4）
> 流水线：doctor → scan → triage → patch(--write) → build(S1–S8) → verify(含外部探针) → eval
> 编排入口：`scripts/run_pipeline.mjs`（本次唯一执行方式，拒绝手工拼命令）
> 全部结论可复核：`pipeline.json` + 本目录下 10 个阶段产物

## 一、目的与结论

回答一个问题：**四阶段流水线能不能把一个真实 Flutter 应用，在无人手工改工程的前提下，跑到"装上、能点、能存数据"，并给出可重算的三个数字。**

结论：**能，且首次拿到非零分子。**

| 指标 | 结果 | 出处 |
|---|---|---|
| 编译成功率 | 通过（C1–C5 五步全链，29.7MB 已签 hap） | `l1_ollama/build.json`、`eval-report.json:metrics.compileSuccess` |
| 功能完备度 | **100.0%（15/15）**，外部探针逐条判定，logClean 全 true | `l1_ollama/features.json`、`verification-report.json:V10` |
| 人工修复数 | **0 处**（工程自身 git 审计，pubspec 改动由 provenance 归因到工具） | `l1_ollama/eval-report.json:metrics.manualEdits` |

`eval-report.json` 的 `ok:true`、`blockers:[]`，四个闸门全开：

| 闸门 | 状态 | 理由 |
|---|---|---|
| Gate1 环境就绪 | open | 全部 critical 项通过 |
| Gate3 骨架合法 | open | 脚手架 + har 归集 + 签名前置检查通过 |
| Gate4 build | open | 五步全链通过且产物已签名 |
| Gate4 device | open | 15/15 功能点 PASS，hilog 无致命命中 |

## 二、环境事实（先说清什么不是工具链的锅）

| 项 | 实测值 |
|---|---|
| 工程基线 | `benchmarks/_cache/l1_ollama`，独立 git 仓库，基线 commit `f6a1baf`（243 个源文件） |
| 上游 | `JHubi1/ollama-app` commit `3759d32049771096b172b99400edae6d4f1a2557` |
| Flutter | `~/fvm/versions/nutpi/3.47.9-ohos-1.0.0/bin/flutter` |
| `DEVECO_SDK_HOME` | `/Applications/DevEco-Studio.app/Contents/sdk`（API 26 / 26.0.0.105） |
| SDK 元数据根 | `~/Library/OpenHarmony/Sdk`（API 20，旧结构 `oh-uni-package.json`） |
| 设备 | 模拟器 `127.0.0.1:5555`，OpenHarmony-7.0.0.105（API 26），Release |
| 屏幕 | 1280 × 2832 |

**基线里包含两处环境适配，必须显式写出**（它们不是迁移产物，而是本机环境的既定前提）：

1. `flutter_tts` 由 git 依赖改为 `path: ~/.pub-cache/git/flutter_tts-607fd86…`
   —— github 直连间歇 502（`git ls-remote` 稳定失败），pub.dev 与 flutter-io.cn 镜像正常。
2. `simple_icons` 由 `^14.6.1` 升到 `^16.23.0`
   —— 14.6.1 的 `SimpleIconData extends IconData` 被 Dart 3 的 `final class` 拦住（P-46）。

**这两处目前仍是人工操作**，所以本报告支持的结论是"**迁移阶段**人工修复 0 处"，
不是"从上游 clone 出来一行不改就能跑"。这一点在第 5 节单独列为缺口。

## 三、阶段走查

| 阶段 | rc | 耗时 | 闸门 | 关键产出 |
|---|---:|---:|---|---|
| doctor | 0 | 1.3s | open | `doctor.json`（20K） |
| scan | 0 | 0.5s | — | `project-graph.json`（108K） |
| triage | 0 | 66.7s | open | `triage.json`（175K，134 条分型） |
| patch(--write) | 0 | 0.5s | open | `scaffold-report.json`、`migration-plan-scaffold.json` |
| build(S1–S8) | 0 | 15.3s | open | `build.json`、`build-artifacts.json` |
| verify | 0 | 138.1s | open | `verification-report.json`、`features.json` |
| eval | 0 | 0.1s | — | `eval-report.json` |

**patch 阶段的 T0 注入实测**：`t0-ohos-deps` 一步注入 4 个联邦插件 ohos 依赖
（`shared_preferences_ohos 2.2.0`、`url_launcher_ohos 6.3.0`、
`file_selector_ohos 0.5.0+2`、`permission_handler_ohos 0.0.8`），
写盘同时登记 `provenance.json`——这是"人工修复 0 处"可被审计的前提。

**注意 build 只用了 15.3s**：这不是跳过了构建，而是增量（`build/` 与 `ohos/` 上一次已生成）。
首次从零构建实测 28.5s–31.3s，产物同为 29.7MB。

## 四、本轮暴露并修复的缺陷（核心产出）

这三个缺陷都是**被"一条命令重跑"逼出来的**——此前手工分步跑，它们全部藏在步骤衔接处。

### 1. S2b 把 T0 联邦插件的"包内无 har"判成致命（误报闸门）

- **现象**：`build.mjs` S2b 报 4 个"必炸问题"，闸门关闭，构建在 S4 之前被拦下。
- **真相**：这 4 个宿主包（hosted，且被复制进 `ohos/entry/oh_modules/`）本身都不带
  `har/flutter.har`；`@ohos/flutter_ohos` 由**工程根** `ohos/har/flutter.har`（7.4MB）提供。
  直接 `flutter build hap` 实测成功（28.5s、29.7MB），`ohos/oh_modules/.ohpm/` 中存在
  `@ohos+flutter_ohos@<hash>=` —— 带 hash 的键名说明它是从**本地 file: 依赖**装入的，
  `oh-package-lock.json5` 里没有任何 registry 版本的 `flutter_ohos`。**没有发生回落。**
- **修法**：判据从"插件包内必须有 har"改为"**全工程必须有本地提供者**"。
  提供者需两项证据同时成立：① `ohos/har/flutter.har` 存在；② ohpm 缓存有
  `@ohos+flutter_ohos@<hash>=`（只有①不算——文件躺着没被装，不能据此给插件豁免）。
  有提供者时降级为提示，无提供者时仍然致命（原判据拦的那类真实风险保留）。
- **断言**：`build.mjs --self-test` B11 覆盖 4 种情形：无提供者→fatal、有提供者→note、
  har 存在→不报、非 `file:*.har`→不报。

### 2. eval 的 `--manifest` 被喂成"期望清单"，完备度静默变 0%

- **现象**：完备度报 `0.0%（0/15）`，看起来像迁移彻底失败。
- **真相**：`--manifest` 的契约是"**探针结果** `features.json`（逐条带 status）"，
  而编排脚本传的是"功能清单（期望，只有 expect）"。`judgeFeatures` 找不到 status，
  PASS 计数为 0，于是给出一个**参数事故冒充的质量结论**。
- **修法**（两层，缺一不可）：
  ① 编排侧不再覆盖 eval 的默认清单路径（默认读 `<state>/features.json`，那才是探针产物）；
  ② 评测侧增加形态判别 `manifestKind()`：只有"有 status"的才折算，期望清单直接拒绝，
     并**进 blocker**（`功能完备度：--manifest 指向的是期望清单…不判通过`），
     不再允许"算不出来就放行"。
- **断言**：E16（probe/expectation/none 三态 + 负向：期望清单不得被当成结果）。

### 3. 人工修复数审计读到了**外层仓库**，报出与工程无关的 3 处

- **现象**：`manualEdits: 3`，明细是 `build.mjs`、`run_pipeline.mjs`、
  `benchmarks/results/...` —— 全是本仓库自己的文件，与迁移工程毫无关系。
- **真相**：工程目录 `benchmarks/_cache/l1_ollama` 被本仓库 `.gitignore` 忽略，
  于是 `git -C <工程> status` **向上找到了外层仓库**，返回的是外层仓库的改动。
  反向同样错：外层仓库干净时会得到 `0 处`——什么都没审计到，却报零。
  此前几次"0 处"正是这种假象。
- **修法**：审计前先验 `git rev-parse --show-toplevel` 必须**等于工程目录**；
  不相等一律返回 `null` 并进 blocker（`不判 0`）。同时给工程建立独立基线仓库，
  并让写盘方（`patch_ohos`）自己登记 `provenance.json`——谁写的谁记，
  不让编排脚本事后自证清白。
- **断言**：E17（toplevel==工程目录才算可审计；外层仓库/非仓库必须拒绝）、
  P26（provenance 重复登记幂等）。

## 五、复现方式与已知缺口

### 一条命令

```bash
node .agents/skills/flutter-ohos-expert/scripts/run_pipeline.mjs \
  --project benchmarks/_cache/l1_ollama --id l1_ollama \
  --results benchmarks/results/<run-id> \
  --manifest benchmarks/features/l1_ollama.json \
  --flutter-bin "$HOME/fvm/versions/nutpi/3.47.9-ohos-1.0.0/bin" \
  --sdk-home /Applications/DevEco-Studio.app/Contents/sdk
```

- `--sdk-home` 只做**环境归一**：注入 `DEVECO_SDK_HOME`，并把
  `tools/ohpm/bin`、`tools/hvigor/bin`、`default/openharmony/toolchains` 加进 PATH。
  少加 toolchains 那段，doctor 的 `env.vars.path_tools` 会把"没配 PATH"判成 critical 红灯。
- 任一阶段 rc≠0 或闸门显式关闭即停（`--keep-going` 可继续）；
  未跑 eval 时 `summary.accept` 恒为 `false`（不拿"没算"当满分）。
- 退出码 0 仅当七阶段全过且 `eval.ok`。

### 已知缺口（不掩饰）

1. **两处环境适配仍在人工**（见第二节）。要真正做到"clone 即跑"，需要在阶段 2′
   增加两个确定性算子：git 依赖不可达时改指向本地 pub-cache 副本、
   `final class` 不兼容依赖的版本升级（后者必须先核对调用点符号仍存在，不能盲升）。
2. **脚手架未从零重建**：本次 `ohos/` 已存在，patch 走 `skip`。首次从零生成实测可用，
   但签名材料（`~/.ohos/config`）依赖 DevEco 一次性写入，纯命令行环境缺该目录会挂在签名。
3. **triage 耗时 66.7s** 且是当前最长单项：134 个包逐个体检 pub-cache，
   属可优化项（缓存分型结果），本次未动。
4. `SDK 元数据根`（API 20）与 `构建 SDK`（API 26）分处两个目录是**本机既定形态**：
   doctor 的 `env.sdk.api_versions` 跨根聚合已覆盖，不构成缺陷。
5. **`l1_ollama/provenance.json` 是事后补档**：本次 `pipeline.json` 生成时，eval 阶段只归档
   `eval-report.json`，不归档 provenance —— 导致"从结果目录复算"会把工具改动算成 1 处人工
   （与 accept 时的 0 处矛盾）。归档清单已补上 provenance，本目录的 provenance 是从
   `<工程>/.flutter-ohos/provenance.json` 原样复制过来的，内容未改动。
   为保持 `pipeline.json` 是"那次运行的真实记录"，未回写修改它。
6. **口径自检的入口**：本文的三个数字可用 `node scripts/acceptance_scorecard.mjs` 复算
   （11 个检查点、权重 104，每条带 evidence）。当前整体完成度 84.6%（88/104），
   未通过的两项是 C4「分母未冻结」（10 条基准待评审）与 C7「分型覆盖 2/10」——
   后者被上游依赖的真实阻塞卡住：`l1_ebook`（flutter-icons）、`l2_folio`（auto_size_text
   走 `git://`）、`l3_localsend`（permission_handler_windows_noop）都要求直连 GitHub
   拉 git 源，`l1_osc` 则卡在 2021 年代码的空安全迁移。这些不计入分子，也不做粉饰。
