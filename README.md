# Flutter 鸿蒙版开发专家智能体

把「Flutter 工程迁到 HarmonyOS」收敛成一条**有闸门、可归因、可复现**的四阶段流水线。

面向 DevEco Code，作为一个 project 级 Skill 交付：`clone` 下来即可用。

---

## 交付状态

| | |
|---|---|
| **交付时间** | **2026-12-23** |
| **当前进度（自行估算）** | **约 83%**（模块加权自评，不是验收达成率；11-25 复核下调） |
| **验收记分卡（可复算）** | **17.3%（18/104）** — `node scripts/acceptance_scorecard.mjs` |
| 验收三指标（2026-11-25） | 编译 **1/10**、功能完备度 **null**、人工修复 **≥2 处**（2 个可审计项目） |
| 封版口径 | 剩余 28 天（今日 2026-11-25），对应设计方案 §八 的 W1–W7 排期 |
| 估算口径 | 按**可被第三方重跑验证的端到端能力**加权，**不按文件数、不按代码行数** |
| 上次更新 | 2026-11-25（人工修复口径 P-181、`--yaml` 崩溃 P-182、基准集按实测下调；上一版 85% 停在 11-20） |

**11-20 那一版为什么从 74% 上调到 85%（逐项复算，不是凭感觉）。** 11-11 之后落了四件事，都有实测命令可复跑：

1. **知识库从 35% 涨到约 65%**：`references/capability-map/` 下 6 个能力族 yaml 已落盘（`app-launch` / `file-paths` / `file-picker` / `permission-acl` / `storage-preferences` / `text-to-speech`），每个都带 `syscap` / `symbols` / `evidence.detail`（源码行号）/ `confidence` / `gaps`。**但它们是"真实映射"而非设计规定的六族**——`_schema.md` / `_index.md` 仍缺，设计文档点名的 storage / path / device / network / media / permission 与现有 6 族只有 3 个概念重叠。所以只给 65%，不给满分。
2. **基准集曾报约 58%，2026-11-25 复核后按实测下调**：`loc` 字段实测仍是 **8/10**、`triage` **2/10**，但 `snapshots/` 目录**只有 `.gitkeep`（0/10）**、`_cache/` 只有 **5/10**（l1_osc / l1_ebook / l1_ollama / l2_mhabit + 一个临时副本）、`features/` 只有 **1/10**。11-20 写的「快照 3/10、缓存 8/10」已无法从当前磁盘复现，按 40% 计（4.0 分）。
3. **压测从 60% 涨到约 65%**：`benchmark-3proj-20261110/` 里 3 个真实工程的 triage 产物已落盘（l1_ollama 138 包全判完、l2_pikapika 25 包、l3_localsend 66 包），第一轮那份 `pipeline.json` 的 `triage rc=3` 已被修复后的分组产物取代。
4. **模板基线从 0 到 100%**：`assets/templates/` 现有 **35 个文件**（ohos-app api26/api20 各 13、plugin-bridge 6、ability 2、3 个 README），全部由 `scripts/export_templates.mjs` 从内联模板渲染；`--check` 纳入交付清单，运行时仍不读本目录。

**2026-11-25 复核：自评从 85% 下调到 83%。** 下调原因只有一条、可逐项核对：基准集模块 58%→40%（−1.8 分），其余模块未变。`benchmarks/snapshots/` 为空、`_cache/` 仅 5/10，说明「基准集跑满」这条路径比 11-20 记录的更靠后。数字变化本身不可怕，可怕的是拿旧数字当现状 —— 所以这一版把复核方式写进来：清点目录、逐项复跑，不引用上一次的自评。

**为什么不到 90%。** 分母仍然没冻结：`projects.yaml` 是 `frozen: false`，10 个基准项目里**当前没有任何一个 accept**（l1_ollama 编译通过但 eval reject，理由是功能完备度 `null` + 人工修复 1 处）、只有 2 个跑过 triage、`snapshots/` 一个都没冻结（0/10）。验收达成率按严格口径算得出来，但只有 **1/10**；真正的短板是**基准集跑满（20 分权重只拿到 13）**与**能力族映射的 schema 与设计口径未对齐（8 分只拿到 5.2）**。`assets/templates` 的 7 分已计入。

> **另一把尺子（可复算）：验收记分卡 `17.3%`（18/104）。** `node scripts/acceptance_scorecard.mjs` 当前输出 `completion.percent=17.3`，未过 **C1/C2/C3/C4/C6/C6b/C7/C8/C9**。它比上面的自评低得多，原因不是实现退步，而是记分卡把"没有产物 / 未冻结 / 没有 accept 项目"一律计 0 —— 这才是可被第三方复核的数字。
>
> **历史口径（不要再引用）**：2026-11-10 那版记分卡是 `84.6%（88/104，未过 C4/C7）`。当时检查点只问"该有的东西在不在"，且没有把验收三指标硬挂在检查点上。两版不可比，正文一律以当前实跑为准。

### 为什么 benchmark 数字这么低（2026-11-25 实跑逐项目归因）

严格编译成功率 = **1/10 = 10%**（分母固定为基准集 10 个项目，不是"已跑项目"）。这不是没跑，而是四类原因分别卡住：

| 项目 | 结果 | 归因 |
|---|---|---|
| `l1_ollama` | 编译 ✅ / 功能 `null` / 人工 1 | HAP 构建、签名、安装、冷启全过；15 项功能探针全 `SKIP`（鸿蒙 PC 上 `uitest dumpLayout` 只见 `XComponent`，Flutter 语义树不可读），人工改 1 处 `pubspec.yaml` |
| `l1_osc` | 构建前受阻（上游） | `sdk: ">=2.0.0-dev.68.0 <3.0.0"` → Dart 3.14 只支持空安全；pub 求解在 build 之前就失败（`pub deps exit=0/stdout 空`，见 P-178） |
| `l2_mhabit` | 构建前受阻（上游） | `test ^1.21.4` + `analyzer ^12.1.0` 与 Flutter 3.50 的 `flutter_test` 冲突，`version solving failed` |
| `l1_ebook` | 编译失败（上游） | `flutter-icons` 扩展 final class `IconData`；`iridium` 的 `SelectionListener` 与 SDK 重名 —— 源码级，不在鸿蒙适配层 |
| 其余 6 个 | 未跑 | `l2_folio` / `l2_pikapika` / `l2_gsy` / `l3_anxreader` / `l3_localsend` / `l4_hybrid` 尚无当轮产物 |

三个数字按口径拆开是：**严格编译 1/10（10%）**；**功能完备度 `null`**（0 个项目产出可复算数值，不记 0 也不记 100）；**人工修复** 可审计的 2 个项目各 1 处（`l1_ollama: pubspec.yaml`、`l1_osc: analysis_options.yaml`），另 8 个项目未测 —— 记分卡分 `manualEdits`（严格）与 `manualEditsAudit`（归档补读）两栏，不许合成一个数。

### 进度明细

| 模块 | 权重 | 完成度 | 折合 | 现状 |
|---|---|---|---|---|
| 阶段 1–4 脚本（确定性工具链） | 25 | 99% | 24.75 | 顶层 `.mjs` + `shared/`（含 `utils` / `plugin-protocol` / `ffi-gen` / `pigeon-gen` / `deveco-cli`）全部可执行且**全部有自检，共 645 条断言**（条数一律取 `selftest_all.mjs` 实跑值，不手抄）；断言有效性用**变异测试**验过——把历史缺陷改回去，对应断言必红。含阶段 3 前置「社区适配优先」：检索 pub.dev/atomgit/github → **询问操作人员** → 是则 git 换源 / 否则编码适配；含**三条协议分流生成**（MethodChannel / Pigeon / FFI），FFI 产物与官方模板逐字节一致；含 **devecocli 自检与自动安装**（只探测不擅自改动，装的时候绝不用 sudo） |
| 真实项目压测与三个验收数字 | 20 | 65% | 13.0 | 9 个对照工程的验证产物已回填 `benchmarks/results/toolchain-e2e-20261110/`，逐轮可用 `eval_report.mjs` 复算三个指标（单项目口径）；9/9 走完五步链、功能完备度 75.0%–100.0%；`benchmark-3proj-20261110/` 补齐 3 个真实工程的 triage 产物（138 / 25 / 66 包，`runtimeErrors=0`）；**10 个基准项目仍只有 l1_ollama 1 个 accept，这组压测数字明确不进验收分母** |
| references 知识库 | 10 | 100% | 10.0 | 10 份齐备：本轮补齐 `ohos-project-anatomy` / `plugin-triage` / `dependency-strategies` / `error-fingerprints.jsonl`（36 条指纹，正则逐字取自 `parse_errors.mjs` 的 PATTERNS）；`FILES.md` 已不再指向不存在的文件 |
| 文档（SKILL / FILES / README / 验收清单） | 10 | 92% | 9.2 | `SKILL.md` 阶段 4 已有 10 段可执行命令与判据（build S1–S8 / 指纹归一化 / 四个观测手段 / 日志免疫），不再缺命令；`docs/delivery-checklist.md` 的断言数已纳入 SA8 自动核对（漏改即红），不再手抄 |
| benchmarks 基准集 | 10 | 40% | 4.0 | `projects.yaml` 10 个项目，配额 3/4/2/1，commit / license 真实核验（`benchmark_audit.mjs --yaml` 现在能跑，`problems=[]`）；`loc` 实测 **8/10**、`triage` **2/10**；但 `snapshots/` **0/10**（只有 `.gitkeep`）、`_cache/` **5/10**、`features/` **1/10** —— 11-20 的「3/10、8/10」已不可复现，按 40% 计 |
| capability-map 能力族映射 | 8 | 65% | 5.2 | API 索引已建（634 个顶层模块 → 10447 个符号，5 文件 9 MB）；**6 个能力族 yaml 已落盘**（app-launch / file-paths / file-picker / permission-acl / storage-preferences / text-to-speech），带 syscap、符号数、源码行号级 evidence、confidence、gaps；**但 `_schema.md` / `_index.md` 仍缺**，且与设计点名的六族（storage/path/device/network/media/permission）只有 3 个概念重叠 |
| assets/templates | 7 | 100% | 7.0 | **35 个静态基线文件**：ohos-app `api26`/`api20` 各 13 个（均为内联模板渲染基线；本轮 E2E 构建走 `flutter create` 骨架，未直接构建这两套基线）、plugin-bridge 6 个（MethodChannel + EventChannel + AbilityAware/StreamHandler + L3 空实现）、ability 2 个 + 各目录 README。由 `export_templates.mjs` 从内联模板渲染，`--check` 守住漂移；运行时仍不读本目录（AGENTS.md ④） |
| evals 用例集 | 5 | 100% | 5.0 | `evals/evals.json` 14 条可执行用例（EV-01…EV-14）已落盘，`run_evals.mjs` 实跑 **14/14 PASS**；含社区适配优先 + 必须询问操作人员的负向用例 |
| 子智能体定义 | 5 | 100% | 5.0 | 4 个（scaffold-engineer / bridge-generator / build-fixer / device-verifier），含硬护栏与 NEVER 断言 |
| **合计** | **100** | — | **≈83.2 → 83%**（11-25 复核） | |

> 权重按"缺了它验收就过不了"的程度分：基准集与压测合计 30%，是当前唯一能让数字从"无法计算"变成"可复现"的路径，所以权重给得最高。
>
> **一处已修正的自身错报**：本表曾写"6 个脚本共 113 条断言"，逐个复跑实测只有 **86 条**（triage 14 / gen_bridge 34 / patch_ohos 13 / parse_errors 8 / verify_device 5 / utils 12），113 无法复现 —— 大概率是把同一断言的正负例重复计入。诚实口径以复跑为准。**技能自己的数字也要能被重跑验证，否则和它要消灭的"假通过"是同一类问题。** 当前 **645 条**的分布见下，每条都能用 `node <script>.mjs --self-test` 复算。

> **83% 衡量的是什么（别误读）。** 它衡量**工程准备度** —— 流水线建好没有、判据是不是可执行断言、知识有没有沉淀。它**不衡量验收达成率**。三条验收指标现在都有明确取值，但离达标很远：严格编译 1/10、功能完备度 `null`、可审计项目中人工修复各 1 处。此刻同时存在几个数字，**彼此不可替代**：
>
> | 数字 | 值 | 复算命令 |
> |---|---|---|
> | 工程准备度（自评，模块加权，2026-11-25） | **83%** | 本页进度明细逐行相加 |
> | 工程准备度（记分卡，可复算） | **17.3%（18/104）** | `node scripts/acceptance_scorecard.mjs` |
> | 验收三指标 | 编译 **1/10**、功能完备度 **null**、人工修复 **≥2 处**（2 个可审计项目） | 同上，`acceptance` 字段 |
> | 工具链压测（不进分母） | 五步链 9/9、完备度均值 90.74% | `toolchain-e2e-20261110/` |
>
> 把任何一个当成"目标达成了"，就是自欺。两个准备度数字相差约 5 倍，说明"模块都建好了"离"验收能过"还很远：**验收达成率是 1/10，功能完备度连样本都还没有**。

<details>
<summary>645 条断言的分布（可逐条复跑，以 selftest_all.mjs 实跑为准）</summary>

| 脚本 | 条数 | 最近新增 |
|---|---:|---|
| `triage_plugins` | 78 | +4（**GATE：空 packages 必须与"全判完"分开**——`coverage` 空集为 `null` 不为 1，`reason` 不得说"均有明确结论"） |
| `gen_bridge` | 93 | 锚表 35 + bind 13 + variant 8 + code 4 + **surface 20（D1–D20 通道提取）** + **path 2 + provenance 4（P-68/P-69 回归锁）**；新增 D16–D20（**`OptionalMethodChannel` + 跨行构造必须提取、`kind` 归一化、保留 `chanClass`、不存在的 `OptionalEventChannel` 不得臆造**）；另含 B11–B13 协议感知 pubspec 补丁 |
| `patch_ohos` | 28 | +6（P17–P20 bundleName 至少 3 段等） |
| `parse_errors` | 13 | +1（`adapter-interface-drift`：主包最新版 + 旧适配包的 kernel 编译错（P-121），普通 Dart 错误不得被抢走） |
| `verify_device` | 28 | — |
| `shared/utils` | 84 | U1–U19 环境/工具类断言 + U20 `isCliEntry` 符号链接入口 + PR1–PR14 协议判定 + FF1–FF19 FFI 生成 + PG1–PG31 Pigeon 生成（其中 PG21/PG22/PG26 三条是**变异测试**：故意注入缺陷，验证对应断言必须判红） |
| `eval_report` | 23 | +2（E16/E17：评测输入形态与审计对象校验） |
| `build_api_index` | 10 | A9/A10 锁 SDK 版本溯源（sdk-pkg.json 优先 / oh-uni-package.json 回退） |
| `audit_adapter_surface` | 83 | **适配面审计**：接口子类/抽象基类/四类通道（含 Pigeon 变量拼接）提取；主包与适配包 platform_interface 版本约束求交；Pigeon 类型 id 双侧比对（A14 负向 130/128、A15 int8 `-126` 归一化、A16 `$suffix` 拼接）；**Dart 层平台白名单 A21–A27（P-94：`else`/`default:` + `throw UnsupportedError` 且无 `isOhos` 判红，修复形状与三种误报形状反向锁定）**；`surface-gap`/`install-blocked`/`codec-type-mismatch`/`dart-platform-guard`/`plugin-context-misuse`/`unknown` 都不算通过；**A43–A45**：`getContext(this)`、`abilityPluginBinding` 未挂载 → `plugin-context-misuse`（P-103，A45 负向锁 `ability.context` 不误伤）；**A50–A52**（P-107）：`Default*Platform` 兜底实现不计入待实现接口，真实形状落 `interface-complete` 不再误判 `surface-gap`，反向锁"extends 非候选基类不得误删"；**A53–A56**（P-110/P-111）：system-only kit 导入 → `system-api-required`、公共 kit 不误伤、能力查询吞码 → `capability-swallow` 告警、有日志不告警；**A57–A60**（P-114/P-112）：`lib/src/legacy/` 的平台守卫不计入主线（真实 `webview_flutter` 落 `interface-complete`）、非 legacy 主线守卫仍命中且返回来源文件、`standalone-adapter` 真实形状告警、`implements: true` 或空方法集不误伤；**A61–A69 运行期安全面（P-117~P-120）**：能力 handler 硬编码 `result.success(true)` → `hardcoded-capability-true`，`result.error` 第二/三参传裸 catch 变量 → `unsafe-error-message`/`unsafe-error-detail`，`result.success(this.x!.y)` 无 null 守卫 → `null-assert-deref`（三类都只提示、A67 锁 verdict 不变）；`getContext(this)` 单独出现降为 advisory（A68）；主包 `ios.`/`android.` 前缀方法不计入 ohos 缺口（A69）；**A70/A71**（P-122）：`assert(x is <私有子类>)` 且基类在 platform interface → `strict-settings-subtype-assert`，公开基类断言不误报；**A72/A73**：适配包 Dart 侧与 ArkTS 侧通道集合完全不相交 → `adapter-channel-split` 并令 `ok=false`（flutter_timezone 半改通道真机复现），单侧为空只是没扫到、不告警；**A74–A76**（P-123/P-124）：`startAbility` 的 Promise 未观察 → `unobserved-start-ability`、`if (e.code = CODE)` → `assignment-in-condition`、Want `type` 通配 MIME → `wildcard-mime-want`（A74b 锁 await/then/回调三种正确写法，A75/A76 各带负向）；**A77/A78**（P-125/P-126）：`catch (e)` 直接把裸 string 拒绝当 BusinessError 用 `e.code`/`e.message` → `business-error-assumption`（`typeof === "string"`/`instanceof`/`String(e)` 归一化不误报、纯日志不报）；`result.error(code, call.method, 真实message)` 把方法名放 message 槽 → `error-slot-swap`（正确顺序与空 details 不误报）；**A79–A81 取帧与错误码形状**（P-127/P-128/P-129：`PixelMapParams` 两个槽位都是裸标识符、同文件无 `getImageInfo`/比例计算 → `single-axis-pixelmap-override`（先探测尺寸补维不误报、显式常量不误报）；`AV_IMAGE_QUERY_(NEXT|PREVIOUS|CLOSEST)_SYNC` → `sync-query-option-fragile`（`AV_IMAGE_QUERY_CLOSEST` 与注释不误报，仅提示）；`result.error("", ...)` → `empty-error-code`（具名码与变量码不误报）） |
| `scan_project` | 25 | +10（**S10–S19**：S10–S15 pub workspace 布局——根无 lib 时定位到应用成员目录、根不得被当应用、成员全非应用时如实退回、单包工程行为零变化、flutter 不在 PATH 不得报成 `exit=null`；S16–S19 ——**跨行构造调用 / 同行不重复计数 / `OptionalMethodChannel` 必须识别 / SDK 里不存在的 `OptionalEventChannel` 不得臆造**） |
| `doctor` | 20 | +14（D7–D17：devecocli 独立检查项 / 不阻塞 Gate 1 / `inferChannel` 分档 / 不可写时拒绝安装且绝不 sudo / 版本走 `package.json` 而非 `--version` / 自动安装超时不许改小 / **任何检查项不得以"抛出异常"收场**）；**D14–D17 缺环境指引**：引用不悬空、nextActions 必须穿过 ProbeReport 两层白名单、明确不自动装 SDK、`--fix` 可装白名单只含 devecocli；**D18–D20**：HarmonyOS 主机三分法、df 表头回退 statfs、E2 只看 pubspec 的 SSH 依赖） |
| `build` | 20 | +2（B16–B18 根工程 SDK 上界预检） |
| `audit_ohos_plugins` | 15 | — |
| `benchmark_audit` | 48 | +1（**F14：`--yaml` 不带值时按仓库默认清单解析**——旧实现把布尔 `true` 传给 `path.resolve` 直接 TypeError，清单校验根本跑不起来） |
| `acceptance_scorecard` | 17 | +1（**S6：Skill 根只取 scripts/ 父目录**——换到 `.claude` / `.agents` / `.deveco` 任一宿主都成立，不许硬编码仓库布局）；**S15–S17（P-181）**：人工修复区分「测了 0 处」与「没测」、归档补读取同项目最新数值、补读不得污染严格口径 |
| `search_ohos_adaptation` | 20 | +3（S18 triage 包名字段 `package` 回归 / S19 空输入不抛错 / S20 T-PLAT 不纳入检索） |
| `apply_community_override` | 20 | **新增**（git 换源：无确认不落盘 / 幂等 / 可回滚，多条负向） |
| `run_pipeline` | 8 | **新增**（退出码双向：分段跑不假红 / 有失败必非 0 / 异常输入按失败处理） |
| `run_evals` | 6 | **新增**（★ 未知 expect 键必须判失败——此前注释声称如此、代码却是静默通过，拼错一个键名该用例就永远绿） |
| `selftest_all` | 8 | +3（**SA6 踩坑编号连续无洞 / SA7 P-59 起必须标来源 / SA8 文档数字治理**——准入规则与手抄数字此前只是句话，没人复核；现在漏标、数字漂移都即红） |
| **合计** | **645** | 以 `node scripts/selftest_all.mjs` 实跑为唯一事实源 |

> **这张表为什么加不出 645。** 上表 19 个受测脚本逐行相加 = **645**；`selftest_all` 自身另有 8 条 SA 断言，不计入 `totalAssertions`。若把 runner 那行也相加是 **653**，多出的 8 条就是 runner 自检。
>
> 口径：**645 = 19 个受测脚本的断言数**（`selftest_all` 输出的那个数），**653 = 本表 20 行字面相加**。正文统一用 645；这里写明差异，免得后来人对着表相加找不到来源。

> 「最近新增」列记录各脚本建立时的增量；后续对照测试轮次的增量为：
> 第五轮 `audit_ohos_plugins` +7（A7–A13）、第六轮 `verify_device` +2（S6/S7）、
> 第七轮 `audit_ohos_plugins` +2（A14/A15）、`verify_device` +2（S8/S9）、`build` +1（B12）、
> 第八轮 `build` +1（B13）、第九轮 `verify_device` +2（S10/S11）、`build` +2（B14/B15）、
> `eval_report` +3（E13–E15）、本轮 `shared/utils` +7（U13–U19）。
> 表内数字一律以 `node <script>.mjs --self-test` 实跑为准，历史手抄值已全部校正。

</details>

### 维护约定

**本表随每次提交更新。** 规则：

1. 完成度只在**有可执行证据**时上调 —— 脚本通过自检、或真机实跑通过、或基准项目跑通。**写完文件不算完成。**
2. 新增模块时同步加行，不同步调总权重；`合计` 必须仍为 100%。
3. 下一次预计在 capability-map 六族映射与设计口径对齐后（目标 90%）；再下一次在 10 个基准项目跑满、三个数字可按项目复算后（目标 100%）。

### 本轮已闭环的证据链

一个 demo 工程（5 个真实 pub.dev 插件：`path_provider` / `connectivity_plus` / `flutter_secure_storage` / `permission_handler` / `torch_light`）在 API 26 模拟器上从零跑到冷启：

| 环节 | 结果 |
|---|---|
| 阶段 2 判型 | 69 条目，unresolved = 0（T0=4 / T1=47 / T2=1 / T3=2 / 平台实现包=12 / 不适用=3） |
| 阶段 2′ 脚手架 | `compatibleSdkVersion` 校准为 `26.0.0`；CAMERA + GET_NETWORK_INFO 权限写入并三语言 reason 齐备 |
| 阶段 3 桥接 | `TorchLightPlugin.ets` 三个方法语义正确、均带 try/catch、返回值类型与 Dart 契约一致 |
| 签名 | `devecocli auth login` → `signature generate`，profile 绑定 `com.example.demo_app` / type=debug |
| Gate4(build) | S1–S7 全过，产物 `entry-default-signed.hap` 22.5MB |
| Gate4(device) | 11 项检查：10 pass / 1 skip（V2 无 p12 口令，由 V2b 等价替代）；V9 逐 API 汇总 |
| **API 覆盖** | **32 个 API 全覆盖（100%），每个都有明确归属**：`PASS 27` / `UNSUPPORTED 3` / `FAIL 2` / `SKIP 0` |
| 评测 | 编译成功 True · 可判定通过率 **93.1%（27/29）** · 迁移产物人工改造 **0 处** · 结论 **reject** |

**32 个 API 的分布**（每个插件按其公开面全量测，不是抽样）：

| 插件 | API | PASS | UNSUPPORTED | FAIL |
|---|---|---|---|---|
| `path_provider` | 9 | 8 | 1（`getLibraryDirectory`，系统无 library 目录） | 0 |
| `connectivity_plus` | 2 | 1 | 0 | 1（`onConnectivityChanged`） |
| `flutter_secure_storage` | 6 | 5 | 0 | 1（`readAll`） |
| `permission_handler` | 12 | 12 | 0 | 0 |
| `torch_light` | 3 | 1 | 2（`enableTorch` / `disableTorch`，无闪光灯） | 0 |

两个 `FAIL` 是**上游插件自身的实现缺陷**，且都只在"测到该 API"时才现形：

- `onConnectivityChanged`：`onListen` 只注册变化回调，**不推当前状态快照** → 网络稳定时永久等不到首事件（`checkConnectivity` 一直是绿的）。
- `readAll`：用 `rawKey.split('_')[1]` 还原 key，而 `write` 存裸 key、前缀常量为空串 → key 全被截断塌缩（`write`/`read`/`delete` 都是对的）。

> 口径说明：`人工改造 0 处` 指 `ohos/` 下的桥接、权限、依赖声明全部由脚本生成；唯一的人工改动是测试执行体 `lib/main.dart`（32 项断言逻辑本身必须人写），已如实计入 `manualEdits=1`。
> 结论 `reject` 是因为那 2 个上游缺陷未修 —— **有缺陷就不给通过**，不用平均分掩盖。

### 本轮对照测试：拿 Google 官方插件验判定链

第二个工程，换一种验法：从 Google 官方 `flutter/packages` 里抽样 **Android/iOS 插件**（排除纯 Dart 包与工具），
用确定性伪随机（种子 `20261108`）抽中 `image_picker` / `url_launcher` / `shared_preferences` 三个**联邦插件**，
再把本技能适配的结果与生态里已有的适配实现（CPF-Flutter/flutter_packages）逐项对照。

**首轮三个包，判定全错**，且错的方向都是"看起来合理"：

| 包 | 首轮判定 | 错在哪 | 按错误判定执行的后果 |
|---|---|---|---|
| `url_launcher` | T0 整合式（零改动） | 形态判据读的是**候选适配包**的 platforms，而不是主包的 —— 候选包按定义就有 ohos，于是"整合式"恒成立 | 加了依赖但主包没声明 ohos → 运行时 `MissingPluginException` |
| `shared_preferences` | T0 整合式（零改动） | 同上 | 同上 |
| `image_picker` | T3 无对应能力（降级） | 联邦主包自身没有 `android/`，surface 提取扫了空目录 → "没提取到系统 API" → 判无能力 | 一个完全可适配的插件被写成"鸿蒙没这个能力" |

修正后（新增断言 N9 / N10、`detectFederated()`、`resolveNativeDirs()`）：三包分别落到
`T0 unintegrated-union` ×2 与 `T2 联邦子包` ×1，Gate2 零未判定。

**真机 28 项 API 的结果，以及在两个版本上做的 A/B：**

| 组 | 配置 | PASS | FAIL | SKIP |
|---|---|---|---|---|
| A | 适配包取 pub.dev 最新稳定版 `2.2.0` | 19 | **3** | 6 |
| B | 适配包取与主包**同号**的 `2.5.4` | 22 | 0 | 6 |
| **C（交付）** | B + 相机能力语义修正 | **22** | **0** | **6** |

A 与 B 的唯一差异是三行日志：`The SharedPreferencesAsyncPlatform instance must be set.`
主包 2.5.4 引入了 `SharedPreferencesAsync` 对应的新抽象类，而 pub.dev 上的适配包停在 2.2.0。
**编译通过、旧 API 全绿、只有新 API 在运行时炸** —— 这正是 SKILL.md 自己声称要消灭的那类问题，
这次是技能自己的"换源建议"制造出来的。修复后 T0 会额外校验版本对齐并给出 `adapter-version-gap`。

| 环节 | 结果 |
|---|---|
| 阶段 2 判型 | 69 条目，unresolved = 0（T0=2 / T1=40 / T2=1 / T3=1 / 平台实现包=22 / 不适用=3） |
| 阶段 3 桥接 | `image_picker` 判 T2，但 Gate3 **主动关闭**：提取到 2 个 `BasicMessageChannel`（Pigeon）、方法级映射 0 条 → 新增的 C10 拦住假通过 |
| Gate4(build) | 五步全链通过，产物 `entry-default-signed.hap` 22.4MB |
| Gate4(device) | 11 项检查：10 pass / 1 skip（V2 由 V2b 等价替代） |
| **API 覆盖** | **28 个 API**：`PASS 22` / `FAIL 0` / `UNSUPPORTED 0` / `SKIP 6` |
| 评测 | 编译成功 True · 功能完备度 **100%（22/22，SKIP 不计入）** · 结论 **accept** |

6 项 SKIP 全部带可区分语义，没有一条是"跑了没反应"：
4 个 picker 是 `ui-opened`（真实调用后系统 photo picker 进程被拉起，3s 无人操作超时 —— **通道可达的正面证据**，
通道没通的话会立即 `MissingPluginException` 判 FAIL），2 个是 `ui-returned`（确实返回了，结果为 null）。

**本轮曝出并修复的 6 个缺陷**，共同点是"都不是崩溃，而是看起来正常"：

| # | 缺陷 | 性质 |
|---|---|---|
| D1 | T0 形态判据读错对象（候选包 vs 主包） | 恒定错误判定 + 死代码 |
| D2 | 联邦主包 surface 提取落空目录 | 可适配插件被判"无能力" |
| D3 | `gen_bridge` 同源缺陷 + Gate3 零映射放行 | **假通过**：全绿的空壳 |
| D4 | T0 不校验适配包版本对齐 | 编译通过、新 API 运行时失效 |
| D5 | `verify_device` 用 `hilog -T Flutter` 抓日志 | Dart 侧 `print` 落在 `XComFlutterOHOS_Native` tag，**全部漏掉** |
| D6 | 日志免疫正则过宽（`freeze` / `201`） | 健康启动被判致命 → Gate4 **假失败** |

自检全库 **98 条**全绿（utils 12 / triage 25 / gen_bridge 35 / patch_ohos 13 / parse_errors 8 / verify_device 5），
其中 triage 本轮从 14 条增至 25 条（N9×2 · N10×2 · 结构夹具×4 · 版本对齐×3）。

**对照的结论，包括对技能不利的部分：**

- 联邦子包结构（主包 `platforms` 加 `ohos.default_package` + 独立 `<name>_ohos` 包）与生态实践一致，这部分判得准；
- `image_picker` 走了与生态不同的协议路线（MethodChannel 而非 Pigeon）：代码量只有对方的 **1/7**
  （Dart 167 vs 851、ArkTS 328 vs 2406），但**代价是放弃类型安全、能力面只做到 1/4**
  （图片缩放 / EXIF / 结果缓存 / 多路相机全无）。代码量小不等于做得好；
- ~~**Pigeon 插件是明确的能力边界**：能识别、能报缺口，不能生成可用桥接 —— 那属于协议层移植，
  不是"能力映射"能覆盖的。遇到 Pigeon 插件，正确期望是"一份明确的缺口报告"，不是"能跑的代码"；~~
  **（该结论已于本轮推翻，见下方"协议分流"）** 当时的判断依据是"C10 拦住假通过、报出缺口"，
  但根因其实是**通道名提取失败**（P-54：Pigeon 用变量传通道名、4 个方法复用同一变量名导致只剩 1 条），
  不是"能力映射覆盖不了"。把提取缺陷误判成能力边界，是会让人永远不去修的那类误判。

**协议分流：MethodChannel / Pigeon / FFI 三套载体，不能套同一模板**（本轮补齐）

| 协议 | Dart 侧特征 | 鸿蒙载体 | pubspec 关键字段 | 产物 |
|---|---|---|---|---|
| MethodChannel / EventChannel | `MethodChannel('x')` / `EventChannel('x')` | ArkTS 类 | `pluginClass` | `.har` |
| Pigeon | 通道名 `dev.flutter.pigeon.<pkg>.<Cls>.<method>` | ArkTS 类 + **每方法一条 `BasicMessageChannel`** | `pluginClass` | `.har` |
| **FFI** | `DynamicLibrary.open('libx.so')` + `ffi.Pointer` | **C/C++ 原生库（CMake）** | **`ffiPlugin: true`** | **`.so`** |

- **FFI 必须还是 FFI**：`ffiPlugin` 与 `pluginClass` **互斥**（官方模板放在两个不同的 handlebars 分支）。
  同时写会让 `hasMethodChannel()` 与 `hasFfi()` 都为真 → 未定义行为。且 FFI **不进 `GeneratedPluginRegistrant`**，
  给它生成 ArkTS 类等于造一段永不实例化的死代码。FFI 产物已与 `flutter create -t plugin_ffi --platforms ohos`
  **逐字节一致（7/7 文件 `diff` 相同）**，`checkFfiLayout` 的 F1–F11 锁定 11 条硬约束。
- **Pigeon 必须还是 Pigeon**：线格式是 `[value]` / `[code, message, details]`，回裸值 Dart 侧解包失败；
  `onMessage` 里未捕获异常**不会**变成 `PlatformException`（引擎只 `Log.e` 后回空 reply → `channel-error`），
  必须自己 try/catch 且保证 `reply` **恰好调用一次**（漏调 = Future 永远 pending）。
  真实包 `file_selector_ios-0.5.3+7` 端到端已跑通：4 处通道、4 个方法、`byProtocol={"pigeon":1}`、Gate3 开。
- 生成器有 **P1–P19 / PG1–PG31** 校验，含★ 导入双向一致性（用到的 har 类型必须 import —— 这条
  `parseDiagnostics` 语法检查**看不见**，只在 `hvigorw assembleHap` 类型解析时报 TS2304）。
  PG21/PG22/PG26 三条是**变异测试**：故意注入缺陷验证对应断言会判红（不会红的断言等于没有）。
- 权限模型上不照抄 Android 是对的：相册/相机都走系统安全 picker，`module.json5` 一条权限都不要，
  而 Android 侧同样能力需要 `READ_MEDIA_IMAGES` + `CAMERA`。

完整报告见对照工程的 `COMPARISON-REPORT.md`。

### 给 5 个编排脚本补断言时，又抓到 3 处问题

判定链的脚本早有断言，串起四阶段的**编排脚本**（`doctor` / `scan_project` / `build` / `build_api_index` / `eval_report`）此前**一条都没有**——而它们恰好是决定"往哪走、算不算过"的部分。补断言的过程本身就是一次审计，抓到三处：

| # | 位置 | 问题 | 性质 |
|---|---|---|---|
| 1 | `build.mjs` | 只有 unsigned hap 时（`signingConfigs` 为空），`gate` 仍 open，且 `nextAction` 指向"进入设备验证"——而装上去必被拒。**指引与证据不一致**，会让人在错误方向上排查 | 会误导人 |
| 2 | `doctor.mjs` | 注释与文档都写"5 项 ★ 判据"，实测 **6 项**（九类内 3 + 独立 3）；README 又写"21 项检查 + 6 项 ★"，实测 **26 项检查含 6 项 ★**（含 devecocli 一项） | 自述与代码不符 |
| 3 | `eval_report.mjs` | `manualEdits` 会把项目目录内**手写的分析文档**也算成"人工修复"——对照工程写完报告再跑，结论从 `accept` 变 `reject`，那 1 处就是报告自己 | 口径缺口 |

第 1 项已修（签名状态如实透出，`nextAction` 改道去补签名）；第 2 项已修（注释改为实测值，并让 `--self-test` 的 D2 断言把 6 锁死，增减会立刻红）；第 3 项**没有单方面修**——改口径等于改判据，需要拍板，已在对照报告里写明两种处置。

**断言有效性用变异测试验过，不是"跑过就算"。** 把四个历史缺陷逐个改回代码里，对应断言全部变红：

```
删掉 deviceGate blocker（复现第 18 轮缺陷）→ E1 红
关掉 features.failed 单列                    → E2 红
把"已签名"判定写死为 true                     → E3 红
去掉"人工修复无法计算"分支                    → E9 红
签名状态判反 / nextAction 不看签名状态        → B2、B4 红
```

（当时）**12 个脚本 + `shared/utils` 共 199 条断言全绿**。这行数字记录的是那一轮的状态，**不是现状** —— 现状见前文分布表（510 条），此处保留只为说明"补断言时抓到 3 处"这个来龙去脉。

### 把基准集从空目录变成 10 个可核验项目

验收原文第一条是"准备 10 个项目（中等规模 10K 代码行）"，而基准集此前是个**空目录** —— 这是整个交付里分值最高、也最容易被质疑的一块。本轮把它立起来了，做法有一条硬规矩：

> **清单不许手写。** 每个字段都必须由 `benchmark_audit.mjs` 现场核验产出。

原因是手写清单几乎必然出错，而且错得不显眼。本轮起草时就自己踩了一次：`reserve` 里两个项目的 commit，我按前 8 位**补全**成了 40 位 —— 看起来像真值，实际是编的。当场删掉，改成 `excluded` 并说明为什么不用。**凭印象补全一个 SHA，和伪造数据没有区别。**

最终 10 个项目的 commit / license / 依赖清单**全部来自真实核验**（GitHub API + jsDelivr 按 commit 取 pubspec），`--yaml` 校验零 problem：

```
total=10  countedInDenominator=10  byTier={L1:3,L2:4,L3:2,L4:1}  medianLoc=29553  measuredLoc=1
```

核验过程本身撞出三个与设计方案不符的事实：

| # | 设计假设 | 实测结果 | 影响 |
|---|---|---|---|
| 1 | L1 = "纯 Dart 为主，≤3 个插件" | **10 个高星应用里一个都没有**。最少的 `flutter-osc` 也有 4 个真插件（webview / image_picker / shared_preferences / barcode_scan） | 原因很朴素：真实 App 几乎必然同时用到存储 + 权限 + 文件。已把分层主维度改为**代码行数**（L1 ≤15K / L2 15–50K / L3 >50K），列进 `openQuestions Q1` 待评审 |
| 2 | 来源是"MIT/Apache 的开源真实应用" | 这个池子比预想的窄：高星 Flutter 应用里 AGPL/GPL 占了不少（`spotube` / `mangayomi` / `JHenTai`），`flutter/samples` 被 GitHub 识别为 `NOASSERTION` | 排除 gpl 后可选范围收窄，`spotube`（50660★）这类只能放弃 |
| 3 | 高星 ≈ 大规模 | **stars 与代码规模无关**。`Flutter-Responsive-Admin-Panel`（22857★）只有 **928 行 17 个文件**，是 UI 模板不是应用 | 直接写进 `excluded` 的 reason，避免下一轮有人再提出来重查 |

还有一处必须提前说清的**未完成项**：`loc` 只有 `pikapika` 一个是实测（31635 行，也是估算系数 29.56 字节/行的校准来源），其余 9 个是 trees API 字节量折算，**误差 ±30%**。所以清单标的是 `frozen: false`（候选态）。脚本在这个状态机上是硬的：

- `frozen: false` → 允许估算，但**每次校验都告警**
- `frozen: true` → **拒绝任何非 `measured` 的值**，直接退出 1

> "先立起来、再逐项做实"和"假装已经做实"的区别，全在这个布尔值上。冻结前必须 clone 实测，否则验收方抽查一次行数，整份报告的可信度就没了。

三条待评审的冲突写进了 yaml 的 `openQuestions`，每条都带"若否决会怎样"：Q1 分层依据、Q2 L4 自建是否计入分母（否决则分母 9，与"10 个项目"冲突）、Q3 老项目是否先做 precheck 现代化（否则编译失败会被算到适配能力头上）。

---

## 为什么需要它

官方鸿蒙智能体（DevEco Code）主攻 ArkTS / ArkUI 原生开发，对 **Flutter 鸿蒙版这套独立工具链**覆盖为零。这不是推测——把官方内置的 7 个 Skill 全量普查一遍，`flutter` 关键词命中只有 2 处：一个文件图标名（`FolderFlutter`），一句设计规范（"若 SDK 需支持 Flutter/React Native 等跨平台环境，需设计桥接层架构"）。**零能力覆盖。**

而 Flutter 迁鸿蒙的真实痛点，官方能力一个也接不住：

| 痛点 | 现状 | 本项目的回答 |
|---|---|---|
| 海量插件直接 `MissingPluginException` | 运行时才炸，无归因 | T3 生成**可诊断空实现**（抛带能力名的 `UnimplementedError`），进缺口清单 |
| 编译通过、真机不可用 | 最难发现的一类 | 语义映射表 + `// TODO(bridge)` 代码内标记 + 真机逐条裁决 |
| 环境问题爆发点离根因太远 | 报错信息指错方向 | 9 类探针共 **25 项检查**（其中 **6 项 ★ 判据**：九类内 3 项 + 独立 3 项），每项带 `evidence` 原始证据 |
| 全靠人工查 API 文档 | 慢、不可复现、会滞后 | 本地 API 索引（634 个顶层 API 模块、10447 个符号的元数据全可机器提取） |
| "迁移完成"没有客观口径 | 只能靠自我声称 | 三个数字可被第三方重跑复现 |

---

## 四阶段流水线

```
① 环境就绪          ② 形态判定           ②′ 脚手架          ③ 桥接生成          ④ 验证收敛
doctor.mjs    →   scan + triage    →   patch_ohos    →   gen_bridge    →   build → fix → verify
   Gate 1            Gate 2              Gate 3            Gate 3             Gate 4
空工程能装能跑     零"未判定"          骨架全合法        每条映射带置信度    可复现 + 零人工修复
```

**顺序不可颠倒**，失败必须归因回它所属的阶段。环境没就绪就动手，后面所有失败都会被算到"迁移能力"上；判定没做完就生成，会把纯 Dart 包当插件白改一遍。

核心判定是一条**三级链**，不是四选一：

```
判定 A 有没有原生实现？ ── 无 ──► T1 纯 Dart（仍须查 Platform.isXxx 裸分支）
        │
       有
        ▼
判定 B 生态已适配？ ── 有 ──► T0 换源（分三档，见下）
        │
       无
        ▼
判定 C 鸿蒙有对应能力？ ── 有 ──► T2 生成桥接
        │
       无
        ▼
   T3 显式降级
```

**判得准 T1，工作量砍一大半**——10K 行的工程往往直接依赖十几个、传递依赖几十个包，其中大多数是纯 Dart，根本不用鸿蒙化。

#### T0 换源不是「加个依赖就行」——实测分三档

同名 `*_ohos` 包存在 ≠ 能替换主包。实测四个真实插件，落在三个不同档位，判错档位就是 `MissingPluginException` 或 `UnsupportedError('unsupported_platform')`：

| 档位 | 硬判据 | 实例 | 实际需要的改动 |
|---|---|---|---|
| **T0-a 透明换源** | `*_ohos` 依赖 `<主包>_platform_interface`，Dart 侧由主包经 `instance` 转发 | `path_provider_ohos`、`connectivity_plus_ohos` | 仅加依赖 |
| **T0-b 换 import** | 同为联邦实现，但**主包的平台分支没有 ohos 分支**，落到 `else` 抛异常 | `flutter_secure_storage_ohos`（主包 9.2.4 只认 web/linux/ios/android/windows/macos 六支，鸿蒙上必然走 `else`） | 加依赖 + **改 import 到 ohos 包**（它自带同名类，多一个 `Platform.operatingSystem == 'ohos'` 分支） |
| **T0-c 换 API** | `*_ohos` **不依赖**主包的 platform_interface，用自有通道与自有类型 | `permission_handler_ohos`（通道 `com.harmonycandies.permission_handler_ohos`，API 是 `checkPermissionStatus(String)` → `PermissionStatusOhos`） | 加依赖 + **整段重写调用点** |

**一条硬判据就能分出真假：看换源包的 `dependencies` 里有没有 `<主包>_platform_interface`。**
没有 → 一定不是联邦实现（`implements` 字段也不会有），把它当 `permission_handler` 用只会得到 `MissingPluginException`。
这与本项目已有的「假 T1 防线」（看不到源码 ≠ 没有原生实现）互为镜像：**看起来能替换 ≠ 真能替换**。

---

## 三个技术难点的解法

**① Android/iOS 原生 API → 鸿蒙 API 的语义映射**

不靠模型记忆，也不靠联网查文档，而是**把 SDK 本身变成可检索的知识库**：

| 事实 | 数据 |
|---|---|
| SDK 内 `.d.ts` 声明文件（全部） | 4174 个 |
| 其中 `build-tools/` 下的编译期内部类型 | 2421 个（非公开 API 面） |
| `ets/api` 顶层 API 模块 | 478 个（`@ohos.*.d.ts`） |
| `hms/ets/api` 顶层模块 | 164 个 |
| **实际索引进 `api-index` 的文件** | **634 个**（= 478 + 164） |
| 索引出的符号 | 10447 个（1486 枚举 / 2683 接口） |
| 覆盖 `@kit` / `@syscap` / `@permission` | 98 Kit / 337 能力域 / 193 权限 |
| 声明里带 `@since` / `@throws` / `@deprecated` | 10447 / 3009 / 1391 条 |

> **口径说明**：4174 的完整构成是 `build-tools` 2421 + `openharmony/ets/api` 677 + `openharmony/js/api` 685 + `openharmony/ets/component` 121 + `openharmony/ets/kits` 47 + `hms/ets/api` 164 + `hms/ets/kits` 56 + `hms/js/api` 3，**加总恰为 4174**，可由 `find $DEVECO_SDK_HOME -name '*.d.ts' | wc -l` 重跑核对。
>
> **`build-tools` 那 2421 个不是鸿蒙 API**（是 tsc 之类编译期内部声明），所以索引只扫顶层 `@ohos.*` / `@hms.*` 模块 —— `build_api_index.mjs` 用 `readdir` 不递归，正好命中 634 个（478 + 164）。符号数与注解条数全部来自 `api-index/_index-manifest.json`。
>
> **本表只写索引实际覆盖的 634 个文件的口径。** 全 SDK 的注解总条数（`@syscap` 约 3.1 万处、`@since` 约 3.2 万处）不是这里的分母，混进同一张表会让人误读成"索引里有 3 万条 syscap"。**规矩：每个数字都要能重跑出来，且必须标明分母。**

检索是三步收敛而非全库 grep：能力域定位 → 模块内查符号 → 签名核对。唯一无法自动化的是**中文语义桥**（用户说"闪光灯"，SDK 里叫 `FlashMode`）——这张表人工维护，初版 120–200 条，约 2 人日，这是如实说明的固定成本。

**② "编译通过、真机不可用"怎么拦**

三层拦截，缺一不可：

- **语义映射表**拦语义差异。标准样本：Android `TORCH_MODE_ON = 1` 是"手电筒常亮"，对应鸿蒙 **`CameraManager.setTorchMode(TorchMode.ON = 1)`**，**不是** `Flash.setFlashMode(FLASH_MODE_OPEN = 1)`——后者只在拍照瞬间闪一下。两边数值都是 `1`，名字也都像"打开"，语义却完全不同：按数值或按名字对齐，都会得到"编译通过、类型正确、运行不报错、行为错"。这类只有语义表能拦。
- **代码内 `// TODO(bridge)` 标记**拦遗忘。L2 近似映射必须在生成位置打标，报告没人读，代码才有人读。
- **真机探针**拦判断失误。`uitest dumpLayout` 能穿透 Flutter 自绘层拿语义控件树（实测取到 53 个节点，含 `XComponent`），配合 `hilog` 模式拦截，让"UI 看着正常但通道已炸"也能被判失败。

**③ 构建报错怎么收敛**

错误指纹化：`sha1(stage | error_code | normalized_message | file_pattern)`，归一化去掉绝对路径、行号、随机 hash、时间戳。命中指纹走声明式修复算子，只有语义问题才升级到模型。

两条必背的高频指纹：

- `Invalid SDK hash`（00308018）——**工具链缺陷，不是项目的错**。host `dart-sdk` 校验 `dart-sdk-ohos` 的产物，build ID 不可能一致。加 `--no-tree-shake-icons`，**默认就带**，别等失败再重试。
- `ohpm install failed`（00306053）——**多半是假性失败**。报错文案说"Verify the Internet connection"，实际网络和仓库都正常。先无条件重跑一次 ohpm。

---

## 验证协议：四态判定与 `not support` 契约

验证结果的**状态语义**比状态数量重要。只分"通过 / 失败"会把硬件差异判成缺陷；只分"通过 / 失败 / 跳过"则会把缺陷藏进"跳过"里 —— 两者都让指标失去意义。

所以设备侧验证用**四态**，每态对应一个可复算的判据：

| 状态 | 含义 | 判定依据 |
|---|---|---|
| `PASS` | 能力真实可用 | 调用成功且返回值满足契约 |
| `UNSUPPORTED` | 能力确实没有，**且被显式声明** | `UnsupportedError` / 约定错误码 / 类型化的 `*NotAvailableException` |
| `FAIL` | 本应可用却失败 | 挂起超时、`MissingPluginException`、返回值类型不符、静默假成功 |
| `SKIP` | 压根没查 | 前置依赖未就绪 |

**关键在 `UNSUPPORTED` 与 `FAIL` 的分界：必须"显式声明"才算不支持。** 静默挂起、静默返回成功一律判 `FAIL`。这条规矩让"没实现"和"实现错了"在指标上彻底分开 —— 前者是可接受降级，后者是要修的东西。

`not support` 的三种合法表达（实测样本）：

| 形态 | 实例 | 判定方式 |
|---|---|---|
| Dart 层直接抛 | `getLibraryPath()` → `throw UnsupportedError('... not supported on OHOS')` | catch `UnsupportedError` |
| 插件约定的错误码 | `enable_torch` → `result.error('enable_torch_not_available', …)` | 码表匹配 |
| 类型化异常 | Dart 侧 `switch(e.code)` 映射成 `EnableTorchNotAvailableException` | catch 具体异常类型（最可靠） |

> **硬约束：桥接侧不得为了"命名统一"改插件的错误码。**
> `torch_light.dart` 写死的是 `case 'enable_torch_not_available':`；若桥接返回 `ENABLE_TORCH_NOT_SUPPORTED`，Dart 会落到 `default` 分支，精确异常退化成通用异常 —— 编译通过、运行不报错、语义丢了。
> 因此码表的唯一可信来源是**插件自己的 Dart 源码字面量**，`gen_bridge` 从源码抽取并生成 `not-supported-codes.json`，同时断言"桥接用到的码必须在码表里"，编造码会让生成阶段直接失败。

一个反面样本说明为什么必须区分：设备无闪光灯时 `enableTorch()` **必须抛 `EnableTorchNotAvailableException`**。如果它静默返回成功就是**假成功** —— 调用方以为灯亮了，实际什么都没发生。验证代码因此把这个场景做成正面断言：静默成功判 `FAIL`。

---

## 仓库结构

`✓` = 已落盘，`○` = 计划中（进度见上方明细）。

```
.agents/skills/flutter-ohos-expert/   ← 主交付（自包含 Skill 包；装到哪个宿主目录由使用者决定）
├── SKILL.md                         ✓ 入口：四阶段流程、闸门判据、ArkTS 契约速查
├── FILES.md                         ✓ 文件清单（官方白名单机制）
├── references/                      领域知识，按需 Grep
│   ├── env-matrix.md                ✓ 环境支持矩阵
│   ├── arkts-bridge-contract.md     ✓ ArkTS 桥接真实契约（源码级）
│   ├── verification-protocol.md     ✓ 四类失败的观测与裁决
│   ├── capability-map/
│   │   ├── api-index/               ✓ 634 个顶层 API 模块的索引（10447 符号，9 MB，5 文件）
│   │   ├── app-launch.yaml          ✓ 能力族映射 ×6（app-launch / file-paths / file-picker）
│   │   ├── permission-acl.yaml      ✓ permission-acl / storage-preferences / text-to-speech
│   │   └── （_schema.md 与 _index.md）  ○ 仍缺，且与设计点名的六族口径未对齐
│   ├── ohos-project-anatomy.md      ✓ 鸿蒙工程解剖
│   ├── plugin-triage.md             ✓ 四型判定可执行规则
│   ├── dependency-strategies.md     ✓ 依赖处置策略
│   ├── error-fingerprints.jsonl     ✓ 36 条报错指纹（正则逐字取自 parse_errors.mjs）
│   ├── pitfall-catalog.md           ✓ 踩坑目录（122 条 P-01…P-122；P-59 起强制标注【真机】/【自检审计】来源，由 SA7 守着，P-01…P-58 为历史欠账不补标）
│   └── criteria-sources.md          ✓ 判据溯源
├── scripts/                         ✓ 确定性工具，20 个 .mjs + 共享库（19 个带自检共 645 条断言；export_templates.mjs 只做基线导出/校验）
├── agents/                          ✓ 4 个子智能体定义
├── assets/templates/                ✓ 35 个静态基线（api26/api20/plugin-bridge/ability；export_templates --check 守着）
└── evals/                           ✓ 14 条可执行用例（run_evals.mjs 逐条跑）
benchmarks/                          ◐ 10 项目清单已落（候选态），快照 3/10，results 有 3 组真实项目产物 + 1 组不进分母的工具链压测
docs/                                ✓ 设计方案、课题原文、社区核实台账
```

> 上表只列主干。`agents/` 实际位于 Skill 目录内（`agents/` 顶层目录为预留，当前为空），因为子智能体须随 Skill 一起被发现（宿主从 Skill 目录内加载它们）。

---

## 安装到任意智能体宿主

**这个仓库是 Skill 的开发源码，不是某个宿主的运行时目录。** 主交付
`.agents/skills/flutter-ohos-expert/` 是一个自包含、符合 Agent Skills 开放标准的 Skill 包：
`SKILL.md`（frontmatter 含 `name` + `description`，且 `name` 与目录名一致）、
`scripts/`、`references/`、`assets/`。**装到哪个目录由使用者决定**，仓库不预设、也不自动写入。

| 宿主 | 项目级 skills 目录 |
|---|---|
| **Codex / 任何认 `.agents` 的智能体（推荐）** | `<repo>/.agents/skills/` |
| Claude Code | `<repo>/.claude/skills/` |
| DevEco Code（OpenHarmony IDE，本 Skill 的实际运行环境） | `<repo>/.agents/skills/`，也认 `<repo>/.deveco/skills/` |

> 取舍：以 Codex 与 Claude Code 的 Agent Skills 规范为权威（`SKILL.md` + `scripts/` + `references/` + `assets/`）。`.agents/skills/` 是 Codex 的原生位置，也得到 DevEco Code 加载器扫描，故作为本仓库的规范落点；Claude Code 用户复制到 `.claude/skills/` 即可。WorkBuddy / CodeBuddy 的私有目录约定不在此列。

把整个 `flutter-ohos-expert/` 复制或链接到目标目录即可，各宿主都有对应的用户级目录
（家目录下的同名 skills 目录）。Codex 明确支持符号链接；Windows 上符号链接可能受权限限制，
直接复制目录最稳妥。

**最小可带资产**：`SKILL.md` + `scripts/` + `references/` + `assets/`。后者目前只有三个空目录，
运行时模板内联在 `scripts/` 里。`agents/` 与 `evals/` 是开发期资产，`FILES.md` 是文件索引，
可以不带 —— 但 `scripts/run_evals.mjs` 与 `scripts/acceptance_scorecard.mjs` 会读
`evals/evals.json`，只带最小资产时不要跑这两个。

**命令里的 `$SKILL_DIR`**：Skill 加载时当前目录通常是**目标工程**，不是 Skill 目录。
`SKILL.md` 与 `FILES.md` 里的脚本命令统一写成 `node "$SKILL_DIR"/scripts/xxx.mjs`，
`$SKILL_DIR` 指本 Skill 目录的绝对路径；宿主若提供 Skill 根变量，直接赋给它即可。

**本机没有环境时**：见 `references/env-matrix.md` §9。本 Skill **不会**自动下载安装
Flutter-ohos SDK / HarmonyOS SDK，也**不会**改写 shell 配置；`doctor.mjs` 只读体检，
缺组件时给出 `nextActions` 指回该节并关闭 Gate 1。唯一可自动补装的是 `devecocli`
（一个 npm 全局包），且必须显式跑 `--fix`。

## 快速开始

```bash
# 基准集校验（阶段 0，先确认分母是真实且可复现的）
node .agents/skills/flutter-ohos-expert/scripts/benchmark_audit.mjs --yaml benchmarks/projects.yaml

# 环境体检（阶段 1）
node .agents/skills/flutter-ohos-expert/scripts/doctor.mjs --project . --out .flutter-ohos/doctor.json

# 工程扫描 + 依赖分型（阶段 2）
node .agents/skills/flutter-ohos-expert/scripts/scan_project.mjs --project . --out .flutter-ohos/project-graph.json
node .agents/skills/flutter-ohos-expert/scripts/triage_plugins.mjs --graph .flutter-ohos/project-graph.json --out .flutter-ohos/triage.json
```

前置条件：Node ≥ 22、DevEco Studio（含 SDK）、ohos 版 Flutter SDK（`flutter --version` 含 `ohos` 标识）。

---

## 交付标准

三个数字，可被第三方重跑复现：

| 指标 | 口径 |
|---|---|
| **构建成功率** | `flutter build hap --release --no-tree-shake-icons` 退出码 0 且产物签名校验通过 |
| **功能完备度** | 「已确认可用 + 已显式降级」/ 功能清单总数，**不允许"未知"残留** |
| **人工修复数** | 全流程人工改动行数，目标 **0** |

固定项目 commit、固定 SDK 版本、固定签名材料，一条命令重跑全部基准项目。**这比报告里写"我们做到了 90%"更有说服力。**

---

## 边界

本 Skill 只补 Flutter 鸿蒙这一段。写 ArkTS 页面、排查鸿蒙原生崩溃、设计稿转 ArkTS、Flutter 的 Android/iOS 常规问题——都不在这里，那些是官方内置 Skill 的职责。**越界会让用户拿到更差的答案。**

---

## License

MIT