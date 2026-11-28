# Flutter 鸿蒙版开发专家智能体 — 设计方案

> 课题：鸿蒙生态开源共建 · 课题 7 `[Skill包/子智能体] Flutter 鸿蒙版开发专家智能体`
> 交付时间要求：**2026-12-23**（今日 2026-11-01，剩余 7.5 周）
> **宿主运行环境：DevEco Code**（`@deveco/deveco-code`）
> 交付形态：**Skill 包 + 子智能体**，复用 DevEco Code 的 build/run/verify 工具链
> 本文档只做方案评审，未写业务代码
> **课题原始描述逐字存档**：`docs/requirements-original.md`（验收唯一基准）

> ## 读这一份方案，先看三件事
>
> **第一，方案的主干是「四阶段流水线」**（§3.1）：`环境就绪 → 形态判定 → 桥接生成 → 验证收敛`。这是按**迁移的真实先后顺序**切，不是按脚本模块切——因为验收判的是"一个项目能不能跑到终点"，而一个项目失败必然落在某一阶段，按阶段切才能把失败**归因到具体阶段与具体判据**。里程碑（§八）因此按「逐阶段打通」排，每周结束必须有一个端到端跑通的阶段。
>
> **第二，官方宿主 DevEco Code 的内置 Skill 中，Flutter 覆盖为零**（全仓 `flutter` 仅 2 处命中，且均非能力型命中）。因此课题原文"填补官方 Skill 矩阵空白"**成立**（§2.0）。
>
> **第三，方案里每一条判据都有一手依据**：SDK `.d.ts` 源码、embedding har 源码、工具链 Dart 源码、或本机实测。核实方式与日期逐条记录在 `references/criteria-sources.md`，随交付物发布，可被第三方逐条复核。**交付物自包含，clone 即用，不依赖任何外部 Skill 或外部仓库。**

## 一、先把验收标准翻译成工程指标

课题原文验收标准只有三条，但每一条都需要先定义口径，否则做完了也无法自证。

| 验收原文 | 本方案口径（建议冻结） |
|---|---|
| 准备 10 个项目（中等规模 10K 代码行），迁移适配**编译成功率 ≥ 80%** | 分母 = 10 个冻结清单内的项目。判定为成功的完整链路：`pub get` → `hvigor assemble` → `flutter build hap --release --no-tree-shake-icons` 退出码 0 → 产物签名通过 → `hdc install` 返回成功 → 冷启动不崩溃。**任一步失败即该项目失败**。验收要求 ≥ 8/10 走完全链 |
| **应用功能完备度 ≥ 80%** | 项目冻结时产出「功能清单」（页面路由节点 + 原生能力调用点，静态提取）。完备度 = 真机自动遍历中"可达且无异常"的功能点数 / 清单总数。10 个项目**加权平均** ≥ 80% |
| **整个过程不需要手工修复代码** | 全程仅允许两类人工动作：启动任务、确认结果。任何**非 agent 工具产生的文件变更**都判为人工修复。用工作区文件指纹审计（每轮记录 `git hash-object` 快照 + 变更来源标记），出现未标记变更即该项目判失败 |
| 支持 **HarmonyOS 6.0.0 及以上** | `compatibleSdkVersion` **必须读 DevEco SDK 的 `sdk-pkg.json` 取值，不可猜**；`targetSdkVersion` 取本机 SDK 对应版本（当前 API 26 / HarmonyOS 26.0.0）；CI 至少在 API 20 与 API 26 两个运行环境验证 |

> ⚠️ **第 1 条的口径里有一个必须写进验收脚本的硬约束（实测确认）**：release 构建**必须带 `--no-tree-shake-icons`**。原因是 oh-flutter 的 `aot_ohos_asset_bundle` 用 **host `dart-sdk`** 去校验 **`dart-sdk-ohos`** 的构建产物，build ID 天然不匹配，必然抛 `Invalid SDK hash`（详见 §九 R8）。这是**工具链自身**的 SDK 管理问题，**在加入自动签名之前就已存在**，与业务代码、与签名都无关。不带这个参数，10 个项目会 100% 判失败——把它写进口径不是"降低标准"，而是排除一个与迁移适配能力无关的工具链缺陷。

> ⚠️ 第 1、2 条的分母完全取决于「基准项目清单由谁定、什么时候冻结」。这是本方案最需要评审拍板的一件事，见第十章决策点 D1。

**三个指标分别由哪一阶段支撑**（先给这张对照，后文按它组织）：

| 验收指标 | 主要靠哪个阶段 | 关键依赖 |
|---|---|---|
| 编译成功率 ≥ 80% | 阶段 2（判型准，不乱改）+ 阶段 3（骨架合法）+ 阶段 4a（错→指纹→修） | 判型准不准，直接决定"有没有必要改"；骨架合法性由模板保证 |
| 功能完备度 ≥ 80% | 阶段 3（语义映射对不对）+ 阶段 4c（真机探针） | L2 映射必须逐条真机裁决，否则只是"编得过" |
| 零人工修复 | 阶段 1 的闸门 + 阶段 4 的指纹回流 | 环境问题必须在阶段 1 就切干净，否则会被误算成"修复" |

---

## 二、方案定位：不做底座，只补领域断面

### 2.0 定位：官方 Flutter 鸿蒙能力为零（据此确认"填补空白"成立）

| 判断 | 结论 | 依据 |
|---|---|---|
| DevEco Code（官方宿主）是否有 Flutter 能力 | **没有**（全仓 `flutter` 命中 2 处，均为噪音） | 官方仓库全仓 grep + `resources/skills/` 目录列举（附录 C.5） |
| 是否存在"另一处官方 Skill 仓库" | **不存在** | 官方组织下仓库全量列举 + 发布主体核对 |
| 课题原文"填补官方 Skill 矩阵空白" | **成立**，不需要"分层理解"或"修正定位" | 上两行 |

**这条判断链值得说明，因为它决定了下游一切。** 官方宿主的能力边界只能从**发布主体与发布渠道**确认——组织名相似、目录名带 `oh-flutter`、README 措辞像官方，都不能作为依据。本方案的做法是：列出该组织下全部仓库，逐个核对发布渠道，再对内置 Skill 目录做全仓 grep。**一个身份判断错了，下游全错**——定位会错、交付形态会错、工作量估算会错、连风险都会定义错。所以评审时最该盯的不是结论漂不漂亮，而是最上游那几条事实性判断是怎么来的。

**事实链**：
1. 官方宿主（DevEco Code）确实不含 Flutter 鸿蒙能力 → 课题痛点真实存在；
2. 生态里已有一批 Flutter 鸿蒙方向的实践（开源适配库、三方博客、经验记录）→ 说明**这个方向有人在走，但缺少一条能自动跑完并自证的链路**；
3. 因此本方案的定位回到课题原文：**填补官方空白，但不闭门造车**——外部实践作为线索来源，任何进入交付物的结论都必须回到一手证据。

### 2.1 判据的来源纪律：每条结论都要能追到一手证据

本方案要用到大量"事实性判据"——某条命令是否可用、某个 API 的真实签名是什么、某个报错码的根因在哪。这些判据一旦写错，会安静地生成错误代码，比编译报错危险得多。所以这里定一条准入纪律：

| 判据类型 | 唯一可接受的依据 | 不接受什么 |
|---|---|---|
| 代码级契约（接口名、方法签名、包名） | **embedding har 源码**、官方 `ohos.tmpl` 模板 | 博客文章、issue 里的片段、模型记忆 |
| 工具链行为（是否自动完成、报错码、产物路径） | **`flutter_tools/lib/src/ohos/*.dart` 源码** | "文档说需要手工做" |
| 环境事实（SDK 版本组合、路径优先级） | **`sdk-pkg.json`、`flutter config --list` 实跑输出** | 猜版本号、抄别人的配置 |
| 运行时行为（能否装机、界面是否可达） | **真机/模拟器实测 + hilog + dumpLayout** | "应该可以" |

四条落地要求：

1. **可溯源**：`references/criteria-sources.md` 逐条记录「判据内容 / 出处（哪份材料、哪行源码）/ 用什么独立方式核实过 / 核实日期」。这份文件不是致谢，而是**让我们自己在半年后还能判断这条判据是否仍然成立**。
2. **可执行**：判据不能只是文档里的一句话。凡是能写成断言的，一律写进 `.mjs` 的判据表。
3. **可回归**：每条判据配一个**负向单测**——构造一个"本应被这条判据拒绝"的输入，断言必须触发。判据写错则测试红，不靠人读文档发现。
4. **不写外部地址**：`SKILL.md`、`references/`、代码注释、README 一律不写外部仓库地址，不写"依赖某 Skill"。**进了交付物的东西，由我们负责。**

> 这四条的直接收益是**交付物自包含**：验收方 clone 下来即可运行，不需要预先安装任何外部能力，也不会因为某个外部材料改名、重构、下架而断链。

### 2.2 我们的三重增量

| 增量 | 内容 | 为什么只有我们做 |
|---|---|---|
| **① 语义映射的确定性支撑** | `api-index`（扫 SDK 4174 个 `.d.ts`）+ `names.zh.json` 中文语义桥 | 现有实践都假设"人来判断鸿蒙 API 该用哪个"。**本地 API 索引 + 中文语义桥是无人做的部分**——且它是 T2 桥接能否自动生成的前提 |
| **② 确定性工具（不是文档）** | 桥接代码**生成**、错误指纹归一与声明式修复、完备度量化 | 现有材料多是"教人怎么做"的流程指引（可执行脚本极少），官方内置 Skill 面向 ArkTS 原生。**"机器直接做对"这一层是空缺的** |
| **③ 闭环编排与量化验收** | 把上述能力串成可重入的自动流程，产出"编译成功率 / 功能完备度 / 零人工修复"三个可被第三方复核的数字 | 课题验收标准要求的就是这三个数字。**没有任何现成产物做端到端编排与指标聚合** |

一句话：**别人给的是"经验与指引"，我们交付的是"能跑完并自证的一条链路"。**

---

## 三、总体架构

本章有两张图，**回答的是两个不同问题，不要混着看**：

| 视角 | 回答什么 | 用在哪 |
|---|---|---|
| **四阶段流水线** | 一个项目进来，**按什么顺序**被处理；每一步的出口判据是什么 | 判断"能不能跑完"、失败归因到哪 |
| **L0–L3 分层图** | 能力**放在哪一层**：哪些是宿主的、哪些是我们的、哪些越跑越准 | 判断"该不该自己写"、交付物形态 |

先看流水线，因为评审最关心的是"项目能不能跑到终点"。

### 3.1 四阶段流水线（本方案的主干）

```
   一个 Flutter 存量项目
          │
   ┌──────▼──────────────────────────────────────────────┐
   │ 阶段 1  环境就绪        Env Ready                     │
   │   工具链 / SDK / 签名 / 设备 四件事全部可运行          │
   │   出口判据：doctor.json 全绿 + 空工程能 build hap 成功  │
   └──────┬──────────────────────────────────────────────┘
          │  env-report.json
   ┌──────▼──────────────────────────────────────────────┐
   │ 阶段 2  形态判定        Plugin Triage                 │
   │   逐依赖回答：是不是插件？纯 Dart 吗？要不要鸿蒙化？    │
   │   出口判据：每个依赖都有结论 + 依据，无"未判定"         │
   └──────┬──────────────────────────────────────────────┘
          │  triage.json（T1 免改 / T0 换源 / T2 生成 / T3 降级）
   ┌──────▼──────────────────────────────────────────────┐
   │ 阶段 3  桥接生成        Bridge Authoring              │
   │   读 android/ios 源码 → 提取原生调用面 → 映射鸿蒙 API  │
   │   → 生成 ArkTS 三接口 + pubspec + registrant          │
   │   出口判据：骨架 100% 合法 + 每条映射带 confidence     │
   └──────┬──────────────────────────────────────────────┘
          │  bridge/（ArkTS 源码 + capability-map.yaml）
   ┌──────▼──────────────────────────────────────────────┐
   │ 阶段 4  验证收敛        Verify                        │
   │   编译 → 装机 → 冷启 → 功能探针 → 完备度数字           │
   │   出口判据：可复现的三个数字（成功率/完备度/人工修复数）│
   └──────┬──────────────────────────────────────────────┘
          │
          └──失败──► 回环：错误指纹 → 判定归因
                     ├─ 归因到阶段 3（映射错/骨架错）→ 重生成
                     ├─ 归因到阶段 2（判型错）        → 重判型
                     └─ 归因到阶段 1（环境/SDK）     → 修环境
```

**为什么要按这四段切，而不是按脚本切**：验收方判的是一个项目成不成，而一个项目失败必然落在某一阶段。**按阶段切，失败就能归因到具体阶段、具体判据**；按脚本切，`doctor.mjs` 挂了到底是环境问题还是阶段 3 依赖它，说不清。

#### 阶段 1 · 环境就绪（Env Ready）

**目标**：让"这个项目在这个机器上能构建"这件事先成立，且可重复。**不碰业务代码。**

**输入**：一个 Flutter 项目路径 + 一台开发机
**输出**：`env-report.json`（每项检测含 `evidence` 原始证据）+ 一份"缺口清单 + 可执行修复命令"

| 四件事 | 必须成立的条件 | 判据来源 |
|---|---|---|
| **工具链** | Flutter 是 ohos 分支且 `frameworkVersion` 可读；`ohpm`/`hvigorw`/`node`/JDK≥17 均可用 | `<sdk>/bin/cache/flutter.version.json`、`ohpm -v` |
| **SDK** | `DEVECO_SDK_HOME` 指向 `$TOOL_HOME/sdk`（**不是** `.../sdk/default`）；目标 API 版本目录存在 | 目录探测 + `sdk-pkg.json` |
| **签名** | `~/.ohos/config` 存在且权限 0700；AGC 已实名；`flutter build hap` 能自动完成签名 | 见 §M0 签名行、R4 |
| **设备** | `hdc list targets` 非空（真机或 ARM 模拟器） | `hdc list targets` |

**阶段闸门（Gate 1）**：在一个**空 Flutter 工程**上跑通 `flutter build hap --release --no-tree-shake-icons` 并成功装机冷启。**这一步过了，后面所有失败都与环境无关**——这是把环境问题和迁移问题彻底切开的关键，也是本方案"零人工修复"能自证的起点。

**这一阶段最容易被低估的三点**（都是本机实测出来的）：
1. SDK 路径"设了"≠"设对了"：`DEVECO_SDK_HOME` 指向 `.../sdk/default` 时，很多命令能跑但行为异常，必须校验层级；
2. `compatibleSdkVersion` **不可猜**，只能读 `sdk-pkg.json` 的 `(version, apiVersion)`；
3. release 构建必须带 `--no-tree-shake-icons`（R8，工具链缺陷，与业务无关）——**不带则 10 个项目 100% 失败**。

---

#### 阶段 2 · 形态判定（Plugin Triage）

**目标**：对依赖树里的**每一个**库给出结论。**这是全流程性价比最高的一步**——判对了，大部分库根本不用改。

**输入**：项目的 `pubspec.yaml` / `pubspec.lock` / 解析后的依赖树
**输出**：`triage.json` —— 每个库一条：`{name, form, decision, evidence, confidence}`

判定不是"四选一"，而是**一条三级判定链**，四型（T0–T3）只是它的叶子：

```
判定 A：它是不是"有原生实现的插件"？
   │  查三处：pubspec 里 flutter.plugin.platforms 是否声明 android/ios；
   │         包目录下是否有 android/ / ios/；
   │         是否有 MethodChannel / Pigeon / FFI 的 Dart 侧代码
   │
   ├─ 否 ──► 纯 Dart 包 ──► 【不需要鸿蒙化，直接可用】   ← 用户提到的关键情形
   │            但仍要查一件事：有没有 Platform.isAndroid / isIOS 的裸分支？
   │            有 → 走 else 分支 → 在鸿蒙上行为错误（不是编译错误，更隐蔽）
   │            → 动作：补 ohos 分支，不改包本身
   │
   └─ 是 ──► 判定 B：生态里有没有已适配的鸿蒙版本？
              │  查 CPF 仓库（命名是 fluttertpc_<库名>，不是 flutter_<库名>）
              │  查 pub.dev 同族 *_ohos 包；查全站而非单一组织
              │  ⚠️ 不可用 atomgit 页面 HTTP 状态判存在（SPA 对任何 URL 返 200）
              │
              ├─ 有 ──► T0 【换源】零代码生成           ← 成本最低，优先吃生态
              │
              └─ 无 ──► 判定 C：它的原生能力在鸿蒙有没有对应？
                         │  读 android/ios 源码，列出它调用的原生 API
                         │  （这一步的产出同时是阶段 3 的输入）
                         │
                         ├─ 有对应 ──► T2 【生成桥接】
                         └─ 无对应 ──► T3 【显式降级】
```

| 型 | 结论 | 动作 | 说明 |
|---|---|---|---|
| **T1 纯 Dart** | **不需要鸿蒙化** | 不改包；仅当有 `Platform.isXxx` 裸分支时补 ohos 分支 | **这类占比通常最高**。很多"我以为是插件"的库其实是纯 Dart，直接可用。把它单独判出来，是省人日最多的一步 |
| **T0 生态已适配** | 需要鸿蒙化，但别人做过 | 改写依赖指向 `fluttertpc_xxx_ohos`，必要时 `dependency_overrides` 锁版本 | **零代码生成**。命名是 `fluttertpc_<库名>`，这是最容易搞错的一处 |
| **T2 需生成桥接** | 需要鸿蒙化，且要自己写 | 进入阶段 3 | 判据是"原生能力有鸿蒙对应"，不是"看起来像" |
| **T3 无法覆盖** | 需要鸿蒙化，但做不到 | 生成**可诊断的空实现**（抛带能力名的 `UnimplementedError`）+ 记入功能清单缺口 | 痛点原文是"直接 MissingPluginException"。我们的最低承诺是**把静默崩溃变成可诊断、可降级、可统计的缺口** |

**阶段闸门（Gate 2）**：依赖树里 **100% 的库有结论**，没有"待定"。且每条结论带 `evidence`（查了哪三处、命中哪一条、为什么这么判）。**"没判"和"判错"是两回事，前者不允许存在。**

> **为什么把"纯 Dart"提到这么高的位置**：用户提的这一点在工程上极其重要——它的潜台词是**别把不需要改的东西也改了**。一个 10K 行的项目，直接依赖十几个、传递依赖几十个，如果每个都按"要适配"去处理，工作量会膨胀数倍且引入不必要的风险。**T1 判得准，等于把工作量砍掉一大半。**

---

#### 阶段 3 · 桥接生成（Bridge Authoring）

**目标**：只对 T2 的库，把"Android/iOS 怎么做的"翻译成"鸿蒙怎么做"。**这是本课题技术核心，也是唯一不可替代的部分。**

这一步内部是多段式，**必须分段，因为每段的确定性程度不同**：

**3a · 提取原生调用面（确定性最高，纯静态分析）**

读 `android/` 的 Kotlin/Java 与 `ios/` 的 Swift/ObjC，提取：
- 通道名（`MethodChannel("xxx/yyy")`）与方法名清单 → **必须与 Dart 侧逐字一致**
- 每个方法调用了哪些**系统 API**（`CameraManager.setTorchMode`、`LocationManager.requestLocationUpdates`…）
- 权限声明（`AndroidManifest.xml` / `Info.plist`）
- 回调/事件流（`EventChannel`）、FFI 符号

产出 `native-surface.json`：**"这个插件到底要鸿蒙做什么"的清单**。这一步不需要模型判断，是纯提取——**能用脚本做的绝不交给模型**。

**3b · 映射到鸿蒙 API（确定性中等，本方案的核心增量）**

对 3a 提取出的每个原生 API，在**本地 API 索引**里找对应：

| 手段 | 数据来源 | 为什么可行 |
|---|---|---|
| 能力族检索 | SDK 自带 **4174 个 `.d.ts`**、470 个顶层模块 | API 知识本来就在本地，不靠查网页 |
| 结构化元数据过滤 | `@syscap`(31070) / `@permission`(2136) / `@since`(31620) / `@useinstead`(3712) / `@throws`(23350) | 权限、版本、废弃替身、抛出条件全部可机器提取 |
| 中文语义桥 | `names.zh.json`（人工维护，唯一非自动项，约 120–200 条） | `.d.ts` 注释全英文、SDK 内 `zh` 字段只有 54 个开发术语——**中文能力名到模块的桥必须人工建** |
| 兜底 | 真机验证（阶段 4） | 语义对不对，编不过和跑不通是两回事 |

映射结果分三级，**这是本方案对"编译通过、真机不可用"这个痛点的正面回答**：

| 级别 | 含义 | 生成行为 |
|---|---|---|
| **L1 精确** | 语义等价，签名可适配 | 直接生成，`confidence: high` |
| **L2 近似** | 能力相近但不完全等价 | 生成 + **强制在代码里写 `// TODO(bridge): <差异说明>`**，`confidence: medium`，**必须**在阶段 4 逐条真机裁决 |
| **L3 无映射** | 鸿蒙无对应能力 | 不生成猜测代码，转 T3 降级并记入缺口 |

> **为什么必须有 L2 这一级**：实测反例——Android `TORCH_MODE_ON=1`（手电筒常亮）与鸿蒙 `FLASH_MODE_OPEN=1`（拍照闪光），**数值相同、语义不同**。按数值或按同名自动对齐，会生成"编得过、跑起来是错的"代码。**L2 的价值就是把"看起来一样"和"真的一样"分开，并把不确定性显式写进代码里**（见 R10）。

**3c · 生成代码（确定性最高，模板保证）**

- ArkTS 三接口骨架：`FlutterPlugin` + `MethodCallHandler` + `AbilityAware`
  - `getUniqueClassName()` **必须等于** pubspec 里的 `pluginClass`
  - 解绑必须 `setMethodCallHandler(null)`
  - **契约以 `flutter_ohos` embedding 的 har 源码为准**，模板逐字节确定
- 补 `pubspec.yaml` 的 `flutter.plugin.platforms.ohos.pluginClass`
- 补 `GeneratedPluginRegistrant` 注册
- 权限映射：`AndroidManifest` / `Info.plist` → `module.json5` 的 `requestPermissions`（`reason` 必须写成 `$string:xxx_reason` 引用，**不能内联中文**）

**阶段闸门（Gate 3）**：生成物能编译通过（`hvigor assemble` 环节无 ArkTS 语法/类型错误），且 **100% 的桥接方法带 `confidence` 标注**。有 L2 就必须有 TODO，有 L3 就必须有缺口记录。**不允许"生成了一堆不知道对不对的代码然后交给运行时"。**

---

#### 阶段 4 · 验证收敛（Verify）

**目标**：把"能编译"和"真能用"分开量化，产出验收要的三个数字。

| 步骤 | 做什么 | 失败归因到 |
|---|---|---|
| **4a 编译** | `pub get` → `hvigor assemble` → `flutter build hap --release --no-tree-shake-icons` | 阶段 3（骨架/类型/映射）或阶段 1（环境） |
| **4b 装机冷启** | `hdc install` → 启动 → 不崩溃（`hilog` 无 fatal） | 阶段 3（注册/初始化/通道名不一致） |
| **4c 功能探针** | 按功能清单逐项：`uitest dumpLayout` 找控件 → 触发 → `hilog` 看异常 → 截图比对 | 阶段 2（判型错）或阶段 3（映射错） |
| **4d 指标聚合** | 编译成功率 / 功能完备度 / 人工修复数 三个数字 | — |

**最重要的一点：失败必须回流，而不是就地打补丁。** 每个失败先走**错误指纹库**（`error-fingerprints.jsonl`）：命中则执行声明式修复算子，未命中则由诊断下沉、并把新指纹沉淀进库。**这套机制让成功率随项目数单调上升**——第 1 个项目遇到的问题，第 10 个项目直接命中。

**阶段闸门（Gate 4）**：三个数字可被第三方重跑复现。**人工修复数必须为 0**（工作区文件指纹审计证明）。

---

### 3.1.1 四阶段与模块设计的对应关系

| 阶段 | 主责模块 | 主责子智能体 | 原编号 |
|---|---|---|---|
| 1 环境就绪 | `doctor.mjs` | —（主 Skill 直接执行） | M0 |
| 2 形态判定 | `scan_project.mjs` + `triage_plugins.mjs` | `scaffold-engineer`（扫描与判型部分） | M1 + M3 前半 |
| 2′ 工程脚手架 | `patch_ohos.mjs` | `scaffold-engineer` | M2 |
| 3 桥接生成 | `gen_bridge.mjs` + `build_api_index.mjs` | `bridge-generator` | M3 后半 |
| 4 验证收敛 | `build.mjs` + `parse_errors.mjs` + `verify_device.mjs` + `eval_report.mjs` | `build-fixer` + `device-verifier` | M4 + M5 |
| 全程 | `references/` 知识库 | — | M6 |

> **M0–M6 的编号保留不变**，因为它们对应脚本与子智能体的**实现单元**，评审看工作量时要按它们核。四阶段是**运行时的流水线视图**，两者是同一件事的两个切面，不是两套设计。下面第五章仍按 M0–M6 展开（实现视角），但每个模块开头都会标明**它服务哪个阶段**。

---

### 3.2 分层图（能力放在哪一层）

**宿主已确定：DevEco Code**（`npm i -g @deveco/deveco-code`，基于 OpenCode 扩展）。这意味着「复用官方 build/run/verify 能力」不再是一句承诺，而是**对齐到具体的工具名与调用方式**。

```
┌──────────────────────────────────────────────────────────────────┐
│  L0  DevEco Code 运行底座（官方，复用，不重做）                    │
│                                                                   │
│  通用能力：read / write / edit / glob / grep / shell / task       │
│  鸿蒙能力：build_project  start_app  hdc_log  verify_ui           │
│            switch_cwd                                             │
│  扩展机制：Skill  MCP  Plugin  子智能体(mode: subagent)            │
│  已有内置 Skill：hmos-arkui-develop-skill / hmos-runtime-fix-     │
│                  skill / hmos-design-to-arkts / deveco-cli /      │
│                  ui-verification-with-deeplink / customize-deveco │
│                  ★ 全部面向 ArkTS 原生，Flutter 侧为零 ────────────│
└───────────────────────────────┬──────────────────────────────────┘
                                │  通过 skill 工具按需加载
┌───────────────────────────────▼──────────────────────────────────┐
│  L1  我们的 Skill（交付物 A）                                      │
│  SKILL.md          触发路由 + 主工作流 + 门禁 + 交付话术           │
│  references/       领域知识（版本矩阵/踩坑/工程解剖/能力映射/契约） │
│  scripts/          确定性工具（Node .mjs 与官方一致，见 §四注）     │
│  assets/           ohos 工程骨架、Ability 模板、ArkTS 桥接模板      │
│  evals/evals.json  ★ 官方事实标准：Skill 质量可被机器校验          │
│  benchmarks/       10 项目清单 + 冻结指纹 + 期望功能清单            │
└───────────────────────────────┬──────────────────────────────────┘
                                │  通过 task 工具派发
┌───────────────────────────────▼──────────────────────────────────┐
│  L2  子智能体（交付物 B，4 个，mode: subagent，上下文隔离）         │
│  scaffold-engineer → bridge-generator → build-fixer ↺              │
│                                    ↘ device-verifier              │
└───────────────────────────────┬──────────────────────────────────┘
                                │  读写
┌───────────────────────────────▼──────────────────────────────────┐
│  L3  领域资产（可迭代，越跑越准）                                  │
│  能力映射表 YAML · 错误指纹库 JSONL · 版本矩阵 · 踩坑案例库        │
└──────────────────────────────────────────────────────────────────┘
```

**两张图怎么一起读**：流水线（3.1）告诉你**顺序**，分层图（3.2）告诉你**每步的能力从哪来**。例如"阶段 3 生成桥接"这一步：契约与模板在 L1（我们的 Skill），执行者是 L2（`bridge-generator`），判据与能力映射在 L3（越跑越准的资产），而编译与装机动作在 L0（宿主的 `build_project`）。**四层各就各位，谁都不越界——这就是"不重做底座"的具体含义。**

---

### 与官方 Skill 的边界（这是我们存在的理由）

**官方 Skill 只有一处来源：DevEco Code 内置 Skill，全部面向 ArkTS/ArkUI 原生。** 下表逐环节对照。

| 环节 | 官方内置 Skill 覆盖 | 我们的补充 |
|---|---|---|
| ArkTS / ArkUI 编码约束 | ✅ `hmos-arkui-develop-skill`（含 quick-apis 与 quick-rules 两套查表） | **直接复用，不重复造**。我们的 ArkTS 模板生成后，加载该 Skill 做语法级校验 |
| ArkTS 运行时崩溃诊断 | ✅ `hmos-runtime-fix-skill`（jscrash 解析脚本齐全） | **直接复用**。它解析的是 ArkTS 层崩溃；Flutter 层 `MissingPluginException` 与 PlatformView 相关崩溃归我们 |
| 设计稿转 ArkTS | ✅ `hmos-design-to-arkts` | 不涉及 |
| 工程构建 / 装机 / 日志 / UI 验证 | ✅ `build_project` / `start_app` / `hdc_log` / `verify_ui` | **直接调用官方工具，不自研 hdc 封装**（可用性待 D11 实测） |
| **flutter_ohos embedding 与 .har 产物** | ❌ 零覆盖 | **本课题核心 ①** |
| **Flutter 插件 → ArkTS 桥接生成** | ❌ 零覆盖 | **本课题核心 ②** |
| **Flutter 侧签名与上架链路** | ❌ 零覆盖（官方签名面向 ArkTS 工程） | **本课题核心 ③** |
| **Flutter 真机踩坑（编译过但真机不可用）** | ❌ 零覆盖 | **本课题核心 ④** |
| **Flutter 鸿蒙环境探测** | ❌ 零覆盖 | 自研 `doctor.mjs`（判据见 §2.1） |
| **插件适配必要性判定** | ❌ 零覆盖 | 自研 `triage_plugins.mjs`（判据见 §2.1） |
| **端到端编排与指标聚合** | ❌ 零覆盖 | **本课题核心 ⑤** |

> 这张表的作用：**证明"填补空白"是事实，不是措辞**。上表 11 行里，官方只覆盖前 4 行且全是 ArkTS 方向；后 7 行全部是我们必须自建的部分。

### 关键设计取舍

| 取舍 | 选择 | 理由 |
|---|---|---|
| 桥接代码用模型生成还是脚本生成？ | **脚本生成，模型只填语义空洞** | ArkTS 桥接有强结构约束（`FlutterPlugin`/`MethodCallHandler`/`AbilityAware` 三件套、通道名必须与 Dart 侧一致、`getUniqueClassName()` 必须等于 `pluginClass`）。结构错了编译不过，让模型逐行写是浪费且不稳定。脚本保证骨架 100% 合法，模型只在"这个方法该调哪个 Kit API"上做判断 |
| 插件适配走"重新发明"还是"先吃生态"？ | **生态优先**：T0 换源 → T1 免改 → T2 生成 → T3 降级 | 鸿蒙生态里已有数百个 Flutter 插件完成了适配。迁移第一原则是**先判断能不能用现成的**，而不是每个都自己写桥接 |
| 修错靠模型自由发挥还是指纹库？ | **指纹库优先，模型兜底** | 同一批 flutter_ohos 报错在 10 个项目里高度重复。第一次遇到由模型诊断并**沉淀成指纹 → 修复动作**，第二次起脚本直接命中。这是让成功率随项目数上升的关键机制 |
| 功能完备度靠人工看还是自动探针？ | **静态清单 + 真机自动化探针** | 人工判定不可复现，验收方也无法复核。用 `uitest dumpLayout` + `hilog` + 截图做可重复的量化，**优先走官方 `verify_ui` 与 `hdc_log` 工具**，缺失能力才自己补 |
| 与官方 Skill 是竞争还是叠加？ | **严格叠加，不重叠** | 官方已覆盖 ArkTS 编码与运行时诊断且质量高，我们重复做只会做出更差的版本。边界见上表 |
| 判据是照抄现成材料还是自己核实？ | **每条都追到一手证据，不照抄** | 二手材料会把别人的失效风险与错误一并带进交付物。**判据只有落到源码或实测上才算成立**，且必须能配一条负向单测——否则判据只是抄来的字符串 |

---

## 四、仓库结构

### 4.0 落盘位置（按 DevEco Code 官方规范）

官方对 Skill 位置有**硬约束**，放错位置会"下一次升级时静默失效"（原文：*a skill placed in the wrong directory silently stops working at the next upgrade*）。三种合法位置：

| 类型 | 源位置（编辑这里） | 运行时位置 | 适用 |
|---|---|---|---|
| **Built-in** | `packages/opencode/resources/skills/<name>/SKILL.md` | `~/.local/share/deveco/skills/<name>/`（启动时从二进制释放） | 随版本发布、需 PR 审查、面向所有用户 |
| **User（global）** | `~/.config/deveco/skills/<name>/SKILL.md` | 同一目录 | 单机个人使用 |
| **User（project）** | `<repo>/.deveco/skills/<name>/SKILL.md` | 同一目录 | 随仓库分发 |

**本课题的交付策略（需评审确认，见 D9）**：

- **主交付形态 = project 级 Skill**，即 `<repo>/.agents/skills/flutter-ohos-expert/`。理由：以 Codex 与 Claude Code 的 Agent Skills 开放规范为权威，`.agents/skills/` 是 Codex 的原生位置、也得到 DevEco Code 加载器扫描；project 级 Skill 随基准集仓库分发，验收方 clone 下来即可用。
- **Claude Code 用户复制到 `.claude/skills/` 即可**（其 skills 扫描默认开启）。WorkBuddy / CodeBuddy 的私有目录约定不在此列。
- **绝不写入** `~/.local/share/deveco/skills/`——那是 DevEco Code 的**运行时产物目录**，每次版本变更会被清空重建，写进去必然丢失。

> ⚠️ **`.opencode/skills/` 在本 fork 中不被扫描**（原文：*is **not** scanned by this fork — it is an upstream leftover, and a skill placed there never loads*）。这是一个很容易踩的坑：看着像"官方自己的 skill 目录"就往里放，结果是哑弹。

### 4.1 目录树

```
flutter-ohos-expert-agent/
├── .agents/skills/flutter-ohos-expert/   # ★ 主交付：Codex/Claude 规范 Skill 包（DevEco Code 亦扫描）
│   ├── SKILL.md                          # 入口（frontmatter 必含 name + description）
│   ├── references/                       # 领域知识（按需 Grep，勿整读）
│   │   ├── env-matrix.md                 # Flutter-ohos × DevEco × SDK × API 矩阵
│   │   ├── ohos-project-anatomy.md       # ohos/ 工程逐文件职责 + 必改点
│   │   ├── plugin-triage.md              # 四型判定可执行规则（含误判反例）
│   │   ├── arkts-bridge-contract.md      # ArkTS 桥接真实契约（源码级）
│   │   ├── dependency-strategies.md      # 联合插件三形态 + overrides 陷阱
│   │   ├── capability-map/               # 能力映射 YAML + ArkTS 片段
│   │   │   ├── _schema.md  _index.md
│   │   │   ├── storage.yaml  path.yaml  device.yaml
│   │   │   ├── network.yaml  media.yaml  permission.yaml
│   │   │   ├── api-index/                # ★ 本地 API 索引（由 SDK 生成）
│   │   │   │   ├── by-capability.json    # syscap → 模块
│   │   │   │   ├── by-module.json        # 模块 → kit/syscap/permission/since
│   │   │   │   ├── symbols.jsonl         # 导出符号逐行索引
│   │   │   │   └── names.zh.json         # ★ 中文语义桥（人工维护，唯一非自动项）
│   │   ├── error-fingerprints.jsonl      # 指纹 → 修复算子（声明式）
│   │   ├── pitfall-catalog.md            # 真机踩坑（现象/根因/判别/修法）
│   │   ├── criteria-sources.md           # ★ 判据溯源：每条判据的出处与独立核实方式（见 §2.1）
│   │   └── verification-protocol.md      # 真机验证协议
│   ├── scripts/                          # 确定性工具
│   │   ├── shared/utils.mjs              # 与宿主内置脚本同构（便于宿主侧复用）
│   │   ├── doctor.mjs                    # 环境探针 + 自愈
│   │   ├── scan_project.mjs              # 工程扫描 → project-graph.json
│   │   ├── build_api_index.mjs           # ★ 扫 SDK .d.ts 生成 api-index
│   │   ├── triage_plugins.mjs            # 四型分型 → triage.json
│   │   ├── gen_bridge.mjs                # ArkTS 桥接生成 + pubspec 补丁
│   │   ├── patch_ohos.mjs                # 脚手架/Ability/build-profile 补丁
│   │   ├── parse_errors.mjs              # 报错归一化 → 指纹匹配
│   │   └── eval_report.mjs               # 指标聚合 → 验收报告
│   ├── assets/
│   │   ├── templates/ohos-app/           # ohos 工程骨架（API20/API26 两套）
│   │   ├── templates/plugin-bridge/      # 插件桥接工程骨架（ArkTS 三接口骨架，已用 embedding har 源码互证）
│   │   └── templates/ability/            # EntryAbility 变体（单 Ability / 混合开发）
│   └── evals/evals.json                  # ★ 官方事实标准，格式见附录 C.4
├── AGENTS.md                             # 开发期协作约定（与官方同名文件对齐）
├── README.md
├── LICENSE
├── agents/                               # 4 个子智能体定义（mode: subagent）
│   ├── scaffold-engineer.md
│   ├── bridge-generator.md
│   ├── build-fixer.md
│   └── device-verifier.md
├── benchmarks/
│   ├── projects.yaml                     # 10 项目清单（仓库/commit/规模/插件画像）
│   ├── snapshots/<project>/              # 冻结快照（源码指纹 + 期望功能清单）
│   └── results/<run-id>/                 # 每轮评测产物
├── .codebuddy-plugin/plugin.json         # 备用：WorkBuddy 形态的包元数据
└── docs/
    ├── requirements-original.md          # ★ 课题原文逐字存档（验收基准）
    ├── design-proposal.md                # 本文档
    ├── evaluation.md                      # 指标定义与复现步骤
    └── delivery-checklist.md             # 提交前自检
```

### 4.2 关于脚本语言的选择

原方案用 Python，**现改为 Node `.mjs`**，理由有三：

1. **与宿主内置 Skill 一致**：DevEco Code 自带的 `hmos-runtime-fix-skill/scripts/` 全部是 `.mjs`，含 `shared/utils.mjs`、`shared/deveco-cli.mjs` 的共享层模式。同构便于互相调用与参考。
2. **零额外依赖**：DevEco Code 本身要求 Node ≥ 22，`.mjs` 可直接跑；Python 需另装解释器，在验收方机器上是额外前置。
3. **可直接复用宿主内置脚本**：`jscrash-parse.mjs` 等脚本是现成的，语言不同就得重写。

> ⚠️ **为什么不用 shell 脚本兜底**：现有可参考的同类工具多用 `.sh` / `.py` / `.ps1`，**没有一个 `.mjs`**。若走"`.mjs` 里 spawn 一个 `.sh`"的跨语言路线，会额外背两个问题：① Windows 上 `.sh` 不可用，需另备 `.ps1` 并按平台选择，脚本要维护两份；② shell 输出是人类可读文本，没有 JSON，下游解析脆弱、文案一改就断。**全部用 `.mjs` 自研，成本更低、鲁棒性更高**，也避免交付物里出现"要另装解释器才能跑"的前置条件。

---

## 五、核心模块设计

### M0 · 环境探针与自愈 `doctor.mjs`

> **服务于阶段 1 · 环境就绪。** 阶段闸门是「空工程也能 build hap 并装机冷启」——本模块负责让这道闸门有据可依（每项检测带 `evidence` 原始证据）。

> **为什么检查项是这九类**：环境问题的成本全在"爆发点离根因太远"——`ohpm` 不在 PATH，报的是依赖解析失败；`DEVECO_SDK_HOME` 指错层级，报的是 `No Hmos SDK found`。九类覆盖（架构 / 磁盘 / JDK / Flutter / DevEco / 工具链 / 环境变量 / 镜像源 / 网络）是穷举"构建前必须成立的前提"，任何一类不成立，后面所有失败都会算到迁移能力上。
>
> 三条实现约束：
> 1. **必须输出结构化 JSON**（`doctor.json`），每项检测带 `evidence` 原始证据——人读文本无法被下游消费，也无法在验收时逐条复核。
> 2. **必须用 `.mjs` 实现**，不 spawn shell（理由见 §4.2）：Windows 上 `.sh` 不可用，且文本解析一改就断。
> 3. **必须自己补齐验收关键判据**，不能只做常规检查。下表标 ★ 的 5 项正是常规脚本的典型盲区——尤其 `sdk-pkg.json` 未读取这一条：`compatibleSdkVersion` 必须从那里取值（§一、§M2），不读它就无法保证产物能装到 HarmonyOS 6.0.0 及以上。

**问题**：flutter_ohos 环境是本课题第一大隐性成本。非 ohos 版 Flutter、SDK 路径含空格、`ohpm`/`node`/`hvigorw` 不在 PATH、`DEVECO_SDK_HOME` 指向错误层级——这些错误在构建阶段才爆发，且报错信息与根因相距甚远。

**做法**：一个探针脚本，输出结构化体检报告 `doctor.json`，并对可确定的项自动修复：

**探针的分层结构**（检测项虽多，但每项都要能独立定位根因，所以按"探针 → 判据 → 自愈"三段拆）：

```
doctor.mjs
  ├─ probePlatform()             → darwin/linux/win32 + arch
  ├─ runProbe(check)             → 单个检测项：spawn / 读文件 / 查环境变量，30s 超时
  ├─ collect(cls)                → 按九类分组串行执行，单项失败不中断整轮
  ├─ mergeLocalChecks()          → 叠加 5 项 ★ 判据（下表），这是我们的独有部分
  └─ emit(doctor.json)           → 统一 schema：{check, status, evidence, autofix}
```

**为什么每项都要 `evidence` 字段**：环境问题的痛点是"报错信息与根因相距甚远"（见上）。`evidence` 要求每个检测项必须留下**可复核的原始证据**（实际执行的命令、原始输出片段、读到的文件路径与取值），而不是只给一个 ✅/❌。这样验收方看到 `compatibleSdkVersion` 不匹配时，能直接看到 `sdk-pkg.json` 里读到的 `(version, apiVersion)` 是什么——**判断依据可审计，不靠解释**。

| 检查项 | 判据 | 自愈动作 | 来源 |
|---|---|---|---|
| Flutter 是否为 ohos 分支 | `flutter --version` 含 `ohos` 标识 | 无（切换需人工决策，给出精确命令） | 公共 |
| Flutter 版本 | 与 `env-matrix.md` 支持的组合比对；**权威来源是 `<sdk>/bin/cache/flutter.version.json` 的 `frameworkVersion`**，不读分支名/目录名 | 无（提示推荐组合） | 公共 |
| Flutter SDK 来源可复现性 | `repositoryUrl` 是否为 HTTPS（SSH 会导致依赖解析失败）；`.fvmrc` 是否使用了本机自建别名 | 提示改写 `.fvmrc` 为标准别名；SSH→HTTPS 需人工确认后修 | 公共 |
| SDK 路径来源 | 按 **`flutter config --ohos-sdk` → `OHOS_HOME` → `OHOS_SDK_HOME` → PATH 反推** 的优先级解析，并报告实际命中的那一层 | 无（报告用，避免"环境变量设了但不生效"的困惑） | **★ 本机补**（官方只查 env，不查优先级） |
| `DEVECO_SDK_HOME` | 目录下存在 `default/openharmony` 或 `default/hms`；**正确值是 `$TOOL_HOME/sdk`，不是 `.../sdk/default`** | 自动探测 DevEco 安装路径并写入项目级 `local.properties` | 公共查存在性；**层级是否正确 ★ 本机补** |
| `ohpm` / `hvigorw` / `node` | `ohpm -v` 等可用 | 自动拼接 DevEco 内置工具路径 | 公共 |
| JDK | **≥ 17**（不是恰好 17；本机 JBR 25 满足下限） | 无（提示；给出切换到 DevEco 内置 JBR 的确切命令） | 公共 |
| 设备 | `hdc list targets` 非空 | 无（提示启动模拟器/连真机） | 公共 |
| 模拟器架构 | 官方：仅 macOS(**arm64**) / Windows(x64)，**不支持 macOS x86**；实战：ohos ≥ 3.22 必须 ARM 模拟器 | 无（提示，并给出 `enable_impeller` 关闭方式作为临时绕过） | 公共 |
| SDK API 版本 | 至少存在 API 20 与 API 26 两个版本目录 | 无（提示缺失项——**本机当前只装了 API 26，缺 API 20**，见 D5b） | 公共 |
| **`compatibleSdkVersion` 可行性** | **读 `sdk-pkg.json` 的 `(version, apiVersion)`，校验与 `build-profile.json5` 实际值一致** | 用 `read_sdk_version` 算子自动改写 | **★ 本机补**（常规环境脚本普遍不读此文件，`grep -c "sdk-pkg"` = 0） |
| **`Invalid SDK hash` 风险预判** | host `dart-sdk` 与 `dart-sdk-ohos` 的 build ID 是否可比对（R8） | 无（提示验收构建需带 `--no-tree-shake-icons`） | **★ 本机补** |
| **双 Dart SDK 不兼容** | `String.allMatches` 参数类型是否为 `String`（非 `Pattern`） | 无（提示：写桥接时注意类型） | **★ 本机补** |
| 签名材料 | `~/.ohos/config` 下有匹配包名的 `.p12/.cer/.p7b`，且目录存在（权限 0700） | **不再自研签名**：只做前置检查与目录补建，实际签名交给 SDK 内置的 `ensureOhosSignedInfo` 自动完成（详见 R4） | 公共 |

> **这张表的分工很干净**：9 项属环境探测的公共常识（任何 Flutter 鸿蒙项目都要查），**5 项必须本项目自研**（标 ★）。那 5 项恰好是常规检查的盲区、也是本课题踩坑最深的地方——**两处是验收硬约束（`sdk-pkg.json` 取值、`--no-tree-shake-icons`），一处是本项目独有的双 Dart SDK 陷阱，一处是"环境变量设了但不生效"的优先级问题，一处是 `DEVECO_SDK_HOME` 的层级正确性**。

**SDK 安装路径选择（`doctor.mjs` 必须做对的分支）**：`fvm install <别名>/<版本>` **对分支和 tag 都可用**（fvm 4.0+ 的 fork 机制，实测见附录 B.2）。手动 clone 是**兜底**，仅在"需要先改文件再初始化"时使用：

| 场景 | 路径 | 命令形态 |
|---|---|---|
| 分支发布（`oh-3.35.7-release`） | fvm 直装 | `fvm fork add ohos <repo>` → `fvm install ohos/<分支名>` |
| tag 发布（`3.47.9-ohos-1.0.0`） | **fvm 直装** | `fvm fork add nutpi <repo>` → `fvm install nutpi/<tag>` |
| 该 tag 的 `flutter_tools/pubspec.yaml` 指向失效仓库（B.6 E2） | 手动 clone → 改 URL → 初始化 | `git clone --depth 1 --branch <tag> <repo> ~/fvm/versions/<别名>/` → 改 pubspec → `bin/flutter --version` |

判别"装成功了没"的标准动作：`fvm api list` 里该版本 `isSetup == true`，且 `<sdk>/bin/cache/flutter.version.json` 的 `frameworkVersion` 等于目标版本。**注意不要用 `type == "release"` 判断**——分支装的版本 `type` 会显示 `unknownRef`，但完全可用。

本机已实测可用：DevEco Studio（SDK API 26 / HarmonyOS 26.0.0）、`ohpm 26.0.0.630`、`hvigorw`、模拟器 `127.0.0.1:5555` 在线、`~/.ohos/config` 已有可复用的自动签名材料，`~/.ohos/flutter-signing` 也已生成；7 个 SDK 版本的完整矩阵见附录 B.5 —— M0 的路径是通的，不是纸面推演。

### M1 · 工程扫描 `scan_project.mjs`（应用工程视角）

> **服务于阶段 2 · 形态判定（前半：先看清工程里有什么）。** 它的产出 `project-graph.json` 是阶段 2 判定的输入，也是全流程唯一事实源。

> **两条实现纪律，决定了 M1 的判据可信不可信**：
>
> **① 判据写成可执行断言，不写成文字。** 库检索最容易误判的地方有 8 处，都是踩过坑才发现的：atomgit 是 SPA（任何 URL 都返 200，不能用状态码判存在）、pub.dev 的 `platforms` 字段不可信（鸿蒙适配库该字段常为 `{}`）、兼容包命名是 `fluttertpc_<库名>` 而不是 `flutter_<库名>`、atomgit raw URL 返回的是 HTML 须走 API contents…这 8 条全部落进 `triage_plugins.mjs` 的 `NEVER` 断言表。
>
> **② 每条断言配一个负向单测。** 构造一个"本应被这条断言拒绝"的输入，断言必须触发。例如 N2 的用例要喂一个返回 200 但不存在的仓库 URL，断言 `probeRepo()` 不得据此判定存在。**判据写错则测试红**——这是把文字判据变成工程资产的唯一办法。
>
> 适配必要性的判定维度同样如此：原生代码 / 平台通道 / 依赖 / pubspec / Dart 侧平台判断，五个维度构成 `triage_plugins.mjs` 判据表的骨架，每一维都对应一个可执行的静态检查。
>
> **还有一层是单库工具无法覆盖的**：上述判据面向**单个三方库**（输入是一个库的仓库路径），而验收要的是**整个应用工程**——Dart 侧全部调用点、依赖树里的传递依赖、`Platform.isXxx` 的裸用法分布、`dependency_overrides` 改写。这个"应用工程视角"是 M1 的真实增量。

产出 `project-graph.json`，作为后续所有环节的唯一事实源：

```jsonc
{
  "flutter": { "version": "3.27.4", "dart_sdk": "3.6.x" },
  "scale": { "dart_loc": 10420, "files": 96 },
  "platforms": ["android", "ios"],
  "routes": [{ "path": "/home", "builder": "HomePage", "file": "lib/pages/home.dart" }],
  "capability_callsites": [
    { "id": "cs_001", "package": "shared_preferences", "api": "getString",
      "file": "lib/store/settings.dart", "line": 42 }
  ],
  "platform_branches": [
    { "kind": "Platform.isAndroid", "file": "lib/util/theme.dart", "line": 18,
      "risk": "ohos 会落到 else 分支" }
  ],
  "deps": { "direct": 14, "transitive": 63 },
  "blockers": []
}
```

扫描要点（这是迁移成功率的第一道闸门）：

- **依赖图**：区分直接/传递依赖，标记传递依赖里带原生实现的包（这类最坑，编译期不报、链接期或运行期才炸）。
- **插件四型分型**：见 M3。
- **平台分支嗅探**：`Platform.isAndroid` / `Platform.isIOS` / `kIsWeb` 的裸用法。鸿蒙上会静默走 else 分支，是"编译通过、行为不对"的头号成因。统一改为 `defaultTargetPlatform == TargetPlatform.ohos`（需 ohos 版 SDK），或用 `Platform.operatingSystem == 'ohos'` 保持双 SDK 可编译。
- **平台条件依赖**：`pubspec.yaml` 里 `dependencies` 加 `platforms:` 或 `dependency_overrides` 的写法，需一并改写。
- **阻塞项识别**：无 ohos 实现且无替代的插件、依赖 Android 专属原生库（`abiFilters`、`.so` 预编译包）、依赖 `dart:ffi` 加载 Android `.so` 的包——提前标红，而不是等编译失败。

`scaffold-engineer` 把图谱翻译成可执行计划 `migration-plan.json`：迁移路径（纯 Flutter app / Flutter module 混合开发）、目标 SDK 版本组合、插件处理清单（按 T0~T3 排序）、风险评级、以及**预估功能缺口**。（此步并入 `scaffold-engineer` 前半段，见 §六）

### M2 · 脚手架与配置适配 `patch_ohos.mjs` + `scaffold-engineer`

> **服务于阶段 2′ · 工程脚手架。** 与判定并行：判定回答「每个依赖怎么办」，脚手架回答「工程本身怎么长成鸿蒙工程」。两者都不碰业务代码。

flutter_ohos 的工程结构与原生鸿蒙工程有若干硬性差异，逐条落到模板与补丁：

1. **`ohos/` 目录生成**：优先用 `flutter create . --platforms ohos` 生成官方骨架，再按补丁规则改写（不自造骨架，避免与 SDK 版本漂移）。
2. **`build-profile.json5`**：`compatibleSdkVersion` = `6.0.0(20)`；`targetSdkVersion` = 目标运行环境；`signingConfigs` 注入签名材料；`runtimeOS: "HarmonyOS"`。
3. **`EntryAbility`**：纯 Flutter 应用走标准 `FlutterAbility`（`configureFlutterEngine` 内先 `super` 再 `GeneratedPluginRegistrant.registerWith(engine)`，官方模板实证）；混合开发走 `UIAbility implements ExclusiveAppComponent`，`onCreate` 中 `FlutterManager.getInstance().pushUIAbility(this)`，并实现 `detachFromFlutterEngine()` / `getAppComponent()`。
4. **`.har` 产物链路 —— 修正：此项新工具链已自动处理，脚本只做校验，不重复实现。**
   `flutter_tools/lib/src/ohos/ohos_plugins_manager.dart` 中已存在三个函数，在 `assembleHars` / `assembleHsps` 之后自动执行：
   - `checkOhosPluginsDependencies`：向 `oh-package.json5` 写入 `dependencies['@ohos/flutter_ohos'] = 'file:<相对路径>/har/flutter.har'` 与各插件 `dependencies[plugin.name] = 'file:.../har/<name>.har'`，并清理旧的 `@ohos` 前缀残留项；
   - `addPluginsModules`：把插件模块追加进工程级 `build-profile.json5` 的 `modules`（带 `targets: [{name:'default', applyToProducts:['default']}]`）；
   - `addFlutterModuleAndPluginsOverrides`：把 `overrides[plugin.name] = 'file:./har/<name>.har'` 写进工程级 `oh-package.json5`。
   因此我们**不再自己写归集逻辑**，而是校验三件事是否都已生效：`har/` 下产物齐全且 debug/release 引擎未混用、`oh-package.json5` 的 `overrides` 无残留绝对路径、`build-profile.json5` 的 `modules` 无重复项。相对/绝对路径由 `local.properties` 的 `useAbsolutePathOfHar` 键控制（读取方为 `SettingsFile`），这是跨机器复现的一个坑点。
5. **`module.json5`**：权限声明从 Android `AndroidManifest.xml` 与 iOS `Info.plist` 反推映射（相机、存储、定位、通知等），生成 `requestPermissions` 与 `reason` 文案。注意 `reason` 在社区文档中写法有误——正确形态是 `$string:xxx_reason` 引用 `resources/base/element/string.json` 的条目，不是内联中文。
6. **`pubspec.yaml` 补丁**：为 T2 插件追加 `flutter.plugin.platforms.ohos.pluginClass`；对 T0 换源改写依赖指向。
7. **签名**：**不自研签名流程**，直接依赖 SDK 内置的 `ensureOhosSignedInfo`（详见 §9 R4）。`patch_ohos.mjs` 只负责在首次构建前确认签名前置条件（AGC 账号已实名、`hdc` 能列出设备、`~/.ohos/config` 权限为 0700），然后让 `flutter build hap` 自己走自动签名。

> **踩坑要点（源码实证）**：`AutoSigner._generate` 里有一条注释值得记入 `pitfall-catalog`——「DevEco Studio 通常在保存签名配置时创建 `~/.ohos/config`；只跑过 Flutter 的机器没有这个目录，而 hap-sign-tool 不能创建缺失的父目录」。所以纯命令行环境首次构建可能挂在签名上，判别方法是看 `~/.ohos/config` 是否存在。

> **签名一致性校验的正确做法**：验收环节想独立验证"签名材料是否配套"时，**不能用 keytool 比对证书指纹**。因为 `.p12` 里是**自签名**证书，而 `.cer` 是由 **AGC CA 签发**的证书——两者签发者不同，指纹**永远不可能相等**（原文的类比很准确：这是"拿两张不同银行发的身份证比照片尺寸"）。正确做法是比对 **SPKI（Subject Public Key Info）公钥**：同一对密钥派生出的自签名证书与 CA 签发证书，**公钥必须一致**。`verify_device.mjs` 的签名校验项按此实现，实现要点在 SDK 的 `signing/x509.dart`（ASN.1 + PEM + CSR + SPKI 解析，221 行）里已有现成可参照的逻辑。

### M3 · 插件分型与 ArkTS 桥接生成 `triage_plugins.mjs` + `gen_bridge.mjs` + `bridge-generator`

> **服务于阶段 2（判型）与阶段 3（桥接生成）。** 本模块横跨两个阶段，因为「判定」和「生成」共用同一份原生调用面提取结果——分开会让提取做两遍。下面按阶段顺序展开：**先判型（2），再生成（3）**，顺序不能反。

**这是本课题的技术核心，也是验收成败的决定项。**

> **ArkTS 桥接的结构契约从哪来，决定了生成器稳不稳**：三接口骨架（`FlutterPlugin` + `MethodCallHandler` + `AbilityAware`、`getUniqueClassName()` 必须等于 `pluginClass`、`setMethodCallHandler(null)` 解绑）直接**从 `flutter_ohos` embedding 的 har 源码读出**，这是权威来源；再用官方 `plugin/ohos.tmpl` 模板做第二证据链对照，两者逐项吻合才写进模板。
>
> **至少两条独立证据指向同一结论才固化**——模板里只留结论，不留出处链接；出处与核实方式记在 `references/criteria-sources.md`。
>
> **为什么骨架必须以"片段内联"而非"运行时读文档"的方式使用**，有两个理由：
> 1. 代码生成模板必须**逐字节确定**，不能运行时去读 Markdown 再让模型解释——那等于把确定性交还给模型。
> 2. 模板必须**随交付物一起存在**。若依赖运行时去读某个外部文件，那份文件的加载成败就会变成我们的成败；内联之后它是否可被加载与我们无关。
>
> 还有一层值得说清：现有可参考的材料多是**"给人看的流程指引"，不生成任何代码**，validate 清单是人工勾选的 checkbox，不是可执行断言。所以"机器生成 + 机器校验"这一层，仍然只有我们在做。

#### 四型分型（阶段 2 的判定结果）

判型不是"四选一"，而是**一条三级判定链**。四型只是这条链的叶子节点。**顺序很重要**——先排除"不用改的"，再找"别人改过的"，最后才自己写：

```
判定 A：它有没有原生实现？（三处并查，任一处命中即为"有"）
  ① pubspec.yaml 里 flutter.plugin.platforms 是否声明了 android / ios
  ② 包目录下是否存在 android/ 或 ios/
  ③ Dart 侧是否出现 MethodChannel / Pigeon / ffi 的调用代码
   │
   ├─ 都没有 ──► 【T1 纯 Dart · 不需要鸿蒙化】
   │              仍须查一件事：有没有 Platform.isAndroid / Platform.isIOS 的裸分支？
   │              有 ──► 鸿蒙上会落到 else，行为错误（编译不报错，最隐蔽）
   │                     ──► 动作：补 ohos 分支，**不改包本身**
   │
   └─ 任一处命中 ──► 判定 B：生态里有没有已适配的鸿蒙版本？
              │  查 CPF 仓库（命名是 fluttertpc_<库名>）
              │  查 pub.dev 同族 *_ohos；全站搜，不只搜一个组织
              │  ⚠️ 禁用 atomgit 页面 HTTP 状态判存在（SPA 对任何 URL 都返 200）
              │  ⚠️ 禁用 pub.dev 的 platforms 字段判鸿蒙支持（适配库该字段常为 {}）
              │
              ├─ 有 ──► 【T0 换源】零代码生成
              │
              └─ 无 ──► 判定 C：它的原生能力在鸿蒙有没有对应？
                         │  读 android/ios 源码列出调用的系统 API
                         │  （此产出同时是阶段 3 的输入，见「原生调用面提取」）
                         ├─ 有 ──► 【T2 生成桥接】
                         └─ 无 ──► 【T3 显式降级】
```

| 型 | 判据 | 处理策略 | 典型占比 |
|---|---|---|---|
| **T1 纯 Dart / 免改** | 三处并查均无原生实现 | **不改动，直接可用。** 仅当存在 `Platform.isXxx` 裸分支时补 ohos 分支 | **最高** |
| **T0 生态已适配** | 存在对应 `fluttertpc_xxx_ohos` / `xxx_ohos` 包，且版本与工程兼容 | 改写依赖指向已适配包（必要时 `dependency_overrides` 锁版本）。**零代码生成** | 高 |
| **T2 需生成桥接** | 有原生实现、无 ohos 平台层，且能力可由鸿蒙 Kit 覆盖 | 进入阶段 3：生成 ArkTS 桥接骨架 + 补 pubspec + 生成 `GeneratedPluginRegistrant` | 中 |
| **T3 无法自动覆盖** | 依赖 Android 专属原生库 / 无对应 Kit 能力 / 闭源 SDK | **显式降级**：生成"可诊断的空实现"（抛 `UnimplementedError` 带能力名，而非 `MissingPluginException`）+ 功能清单标记缺口 + 尝试纯 Dart 替代 | 低但必须存在 |

> **T1 排在第一，是本方案最省钱的一条设计。** 用户提的那点很关键：**很多"我以为是插件"的库其实是纯 Dart，根本不用鸿蒙化。** 一个 10K 行的项目直接依赖十几个、传递依赖几十个，如果每个都按"要适配"去处理，工作量会膨胀数倍，还会引入不必要的改动风险。**判得准 T1，等于把工作量砍掉一大半**；判错 T1（把纯 Dart 包当成插件去改），则是纯浪费且可能改坏。
>
> 反过来，**T1 有一个必须查的例外**：纯 Dart 包不用鸿蒙化，但如果它里面写了 `Platform.isAndroid` 这类裸分支，鸿蒙上会掉进 `else`——**编译通过、行为错误**。这类问题的隐蔽性比编译错误高一个量级，所以 T1 的结论必须带一句"已检查平台分支"，不能只写"纯 Dart"。

> **T3 的处理方式同样关键。** 课题痛点原文是"海量插件直接 MissingPluginException"，那我们的最低承诺是**把不可用的能力变成可诊断、可降级、可统计的缺口**，而不是让它静默炸在运行时。

#### 原生调用面提取（阶段 3a · 纯静态分析，不交给模型）

**这是"读 android/ios 源码，看它调了哪些系统 API"这一步的具体做法**，也是用户流程里第 3 点的前半段。

输入与输出都是结构化的，**能用脚本做的绝不交给模型**：

```
输入
  lib/**/*.dart                    → 通道契约（权威）与方法清单
  android/src/main/**/*.kt|java    → 调用了哪些系统 API、参数怎么解、错误码怎么回
  ios/Classes/**/*.swift|m         → 同上（用于交叉对照，不作为生成依据）
  AndroidManifest.xml / Info.plist → 权限与能力声明

提取
  ├─ 通道名 + 方法名清单（逐字保留，必须与 Dart 侧一致）
  ├─ 每个方法体内的系统 API 调用（类名.方法名）
  ├─ EventChannel / 回调 / FFI 符号（流式与同步调用的不同处理）
  └─ 权限声明清单

输出 native-surface.json
  {
    "package": "camera",
    "channels": [{ "name": "plugins.flutter.io/camera", "methods": ["availableCameras", "takePicture"] }],
    "native_calls": [
      { "method": "setFlashMode", "android": "CameraManager.setTorchMode", "ios": "AVCaptureDevice.torchMode" }
    ],
    "permissions": ["ohos.permission.CAMERA"]
  }
```

> **为什么必须先提取再映射**：把"提取"和"映射"混在一起，模型会一边读代码一边猜 API，**猜错的地方没有任何记录**。先固化成 `native-surface.json`，映射阶段就变成"对着一张清单逐条查索引"——**每条的结论都能被复核，漏掉一条也能被数出来**。这是把开放式任务收敛成可计数任务的标准手法。

#### T2 桥接生成的输入输出（阶段 3b–3c）

输入三个事实源，交叉校验后生成，避免模型幻觉：

```
Dart 侧（通道契约的权威来源）
  lib/**/*.dart  →  MethodChannel('channel.name') / invokeMethod<T>('m', args)
                 →  EventChannel('channel.name')（流式能力必须走 EventChannel）
Android 侧（语义与参数结构的权威来源）
  android/src/main/**/*.kt|java  →  方法实现里调用了什么、参数怎么解、错误码怎么回
能力映射表（鸿蒙实现的知识来源）
  references/capability-map/*.yaml
```

能力映射表用声明式 YAML，示例（`path.yaml` 节选）：

```yaml
package: path_provider
strategy: bridge
```yaml
package: path_provider
strategy: bridge
channel: plugins.flutter.io/path_provider
base_class: MethodChannelPathProvider
methods:
  - name: getTemporaryDirectory
    dart_returns: "String?"
    ohos:
      kit: "@ohos.file.fs"
      # 模板渲染，占位符由生成器注入
      body: |
        const ctx = this.abilityContext;
        result.success(ctx.tempDir);
  - name: getApplicationDocumentsDirectory
    dart_returns: "String?"
    ohos:
      kit: "@ohos.file.fs"
      body: |
        const ctx = this.abilityContext;
        result.success(ctx.filesDir);
  - name: getApplicationSupportDirectory
    dart_returns: "String?"
    ohos:
      kit: "@ohos.file.fs"
      body: |
        const ctx = this.abilityContext;
        result.success(ctx.filesDir);
```

生成器输出（每个 T2 插件）：

```
ohos/
├── index.ets                       # 导出插件类
├── oh-package.json5
├── build-profile.json5
└── src/main/
    ├── module.json5
    └── ets/
        ├── components/plugin/XxxPlugin.ets   # FlutterPlugin + MethodCallHandler + AbilityAware
        └── components/model/XxxModel.ets     # 参数/返回结构（按 Android 侧字段对齐）
```

硬约束（脚本强校验，不靠模型记忆）：

- `pluginClass`（pubspec）必须等于 ArkTS 侧 `getUniqueClassName()` 返回值，否则注册表找不到类；
- 通道名必须与 Dart 侧逐字符一致（含 `plugins.flutter.io/` 前缀）；
- 需要 Ability 上下文的插件必须同时 `implements AbilityAware`，否则拿不到 `abilityContext`；
- 流式接口必须用 `EventChannel` + `EventSink`，用 `MethodChannel` 会表现为"收不到后续事件"；
- 生成后强制 `ohpm install` + ArkTS 语法检查（`hvigor assembleHar` 或 tsc 级校验），语法错误在第 0 轮就暴露。

#### ★ 核心难题：Android/iOS 原生 API → 鸿蒙 API 的语义映射怎么落地

这是 T2 桥接里唯一"无法纯靠结构约束解决"的环节，也是全方案的技术难点所在。问题的本质是三段映射：

```
Android 实现（Kotlin/Java）        鸿蒙 API（ArkTS）
  cameraManager.setTorchMode()  →  ？？？
  Build.MODEL                    →  ？？？
  Vibrator.vibrate()             →  ？？？
```

**关键事实（本轮实测）：鸿蒙 SDK 自带完整的 API 类型声明，我们不需要"设计一套检索方案"，而是"把 SDK 本身变成可检索的知识库"。**

我在本机 DevEco Studio 里实测到：

| 事实 | 数据 |
|---|---|
| `.d.ts` 类型声明文件总数 | **4174 个** |
| `js/api/` 顶层 API 模块 | **470 个**（`@ohos.*.d.ts`） |
| 带 `@kit` 分类标注 | 468 处，共 **28 个 Kit**（AbilityKit 79 / ArkUI 49 / ConnectivityKit 39 / BasicServicesKit 39 / ArkData 19 …） |
| 带 `@syscap` 能力域标注 | **31070 处** |
| 带 `@permission` 权限标注 | **2136 处** |
| 带 `@since` 版本标注 | **31620 处** |
| 带 `@useinstead` 废弃替代指向 | **3712 处** |
| 带 `@throws` 错误码说明 | **23350 处** |
| 注释语言 | **全英文**（含中文的文件数 = 0） |

**这些标注全部是可机器提取的结构化元数据**，意味着映射不依赖模型记忆，也不依赖人工查网页文档。

##### 落地方式：本地 API 索引（`api-index`）

`scripts/build_api_index.mjs` 扫 `$DEVECO_SDK_HOME/default/openharmony/js/api/*.d.ts`，产出一份二分索引：

```
api-index/
├── by-capability.json     # syscap → 模块列表（按能力域聚类，约 300 个能力域）
├── by-module.json         # 模块 → { kit, syscap, permission[], since, 导出符号[] }
├── symbols.jsonl          # 每个导出符号一行：模块/符号名/签名/since/permission/throws
└── names.zh.json          # ★ 中文语义桥（人工维护，见下）
```

然后检索是三步收敛，**不是一次全库 grep**：

```
① 能力域定位     Android API 名 → syscap 候选（如 Camera.Core / MultiMedia.Vibrator）
② 模块内检索     syscap 对应的少数几个模块内 grep 符号名
③ 签名核对       取完整参数/返回值/抛出错误码，进入生成模板
```

##### 一个完整的实测样例（闪光灯）

这是本轮真实跑通的，用来说明每一步能拿到什么：

```
① 关键词定位
   $ grep -rl "torch" $SDK/*.d.ts
   → @ohos.multimedia.camera.d.ts（另有 http / camera.json 为噪音）

② 符号检索（7604 行的模块内）
   $ grep -n "FlashMode" @ohos.multimedia.camera.d.ts
   1671:    enum FlashMode {
   1738:        isFlashModeSupported(flashMode: FlashMode): boolean;
   1759:        getFlashMode(): FlashMode;
   1775:        setFlashMode(flashMode: FlashMode): void;

③ 语义对齐 —— ★ 这里发现一个真实的坑
   HarmonyOS FlashMode:            Android CameraManager:
     FLASH_MODE_CLOSE       = 0      TORCH_MODE_OFF      = 0
     FLASH_MODE_OPEN        = 1      TORCH_MODE_ON       = 1
     FLASH_MODE_AUTO        = 2
     FLASH_MODE_ALWAYS_OPEN = 3
```

**数值顺序碰巧一致，但语义不对等**：Android 的 `TORCH_MODE_ON` 是"手电筒常亮"（对应鸿蒙 `FLASH_MODE_ALWAYS_OPEN = 3`），而**不是**鸿蒙的 `FLASH_MODE_OPEN = 1`。如果按"数值对齐"生成桥接，`setTorchMode(true)` 会被错映射成 `setFlashMode(FLASH_MODE_OPEN)`，真机表现是"拍照时闪一下"而不是"手电筒一直亮"。

**这正是课题说的"编译通过、真机不可用"的典型样本**——代码能编、类型对、运行不报错，但行为是错的。这类错误**只有语义映射表能拦住**，任何静态分析或编译校验都发现不了。

##### 元数据还顺带解决了三个附属问题

第 ③ 步的 `@throws` 让桥接能生成**正确的错误码处理**，而不只是 happy path：

| 标注 | 闪光灯样例 | 桥接里的用途 |
|---|---|---|
| `@throws` | `7400103 - Session not config.` | `result.error("camera_error", msg, {"code": 7400103})` |
| 前置条件 | "1. `hasFlash` 检查 2. `isFlashModeSupported` 检查" | 生成**前置校验代码**，而不是直接调 |
| `@permission` | 相机相关模块标注所需权限 | 自动写入 `module.json5` 的 `requestPermissions` |
| `@since` | `setFlashMode` 是 `since 11` | 与 `compatibleSdkVersion` 做**版本可用性校验**，低版本直接判 T3 |
| `@useinstead` | 旧接口指明替代者 | 生成时避开废弃 API，不落进坑里 |

##### 真正的瓶颈：中文语义桥（`names.zh.json`）

**这是唯一无法自动化的部分，也是我必须如实说明的成本。**

`build-info.json` 的 `zh` 字段在 SDK 里只有 54 个 key，且只是模块级一句描述；`pid-enum-zh` 里全是 `syscap`、`ability`、`arkui` 这类开发术语，**没有业务词汇**。而 `.d.ts` 注释是纯英文。

后果很直接：

> 用户说"我要做**扫码**"，SDK 里没有 `scan` 这个词的 API 模块；真正要用的是 `@ohos.multimedia.camera` + `@ohos.multimedia.image` + 一个三方 `@ohos/scan-*` 库。
> 用户说"**闪光灯**"，SDK 里的词是 `FlashMode`；中文到英文这一步，只能靠人。

所以 `names.zh.json` 是一张**人工维护的中→英能力词表**，格式很朴素：

```json
{
  "闪光灯": ["flash", "torch", "FlashMode"],
  "扫码": ["camera", "barcode", "scan"],
  "剪贴板": ["pasteboard"],
  "振动": ["vibrator"],
  "定位": ["geoLocationManager", "geolocation"],
  "设备型号": ["deviceInfo", "MODEL"]
}
```

**成本估算（需要评审知悉）**：初版覆盖 6 个能力族（存储/路径/设备/网络/媒体/权限）约 **120–200 条**，人工约 **2 人日**。这是 W2 的固定投入，不是"顺手做做"。

##### 三级降级：不能解决的怎么办

不是每条映射都能查到，必须有明确的失败路径，而不是让模型猜：

| 级别 | 条件 | 处理 | 记录 |
|---|---|---|---|
| **L1 精确映射** | 索引命中 + 语义表确认 | 生成可执行桥接 | `confidence: high` |
| **L2 近似映射** | 索引命中但语义有差异（如 FlashMode 情况） | 生成桥接 + `// TODO(bridge): 语义差异待实测` + **在代码里显式标注差异点** | `confidence: medium` |
| **L3 无映射** | 索引未命中 / 语义表无此项 | **判 T3，不尝试猜测**。生成可诊断空实现（抛 `UnimplementedError` 带能力名），进缺口清单 | `confidence: none` |

**为什么 L2 一定要写进代码而不是只写进报告**：真机验证阶段（M5）是看代码与行为的，报告没人读。把 `// TODO(bridge)` 钉在生成位置，`device-verifier` 才能按标记逐条验证，`build-fixer` 才能按标记回流。

##### 与人工查文档的关系（回答"如何解决"的核心）

| 环节 | 谁来做 | 说明 |
|---|---|---|
| 定位可能相关的 API | **脚本 + 本地索引** | 秒级、离线、可复现，不依赖网络 |
| 取准确签名/权限/错误码 | **脚本 + `.d.ts`** | 比网页文档更准（文档会滞后于 SDK） |
| 判断语义是否真的等价 | **模型 + 语义表 + 真机验证** | 这是唯一需要判断力的环节，也是最容易错的地方 |
| 中文能力名 → SDK 术语 | **人工维护语义表** | 一次性投入，之后可复用、可增量 |
| 最终确认"真机可用" | **M5 设备验证** | 语义映射的最终裁判 |

> **一句话总结**：把"查文档"从人工动作变成**本地索引检索 + 人工维护的中文语义桥 + 真机验证兜底**三段式。SDK 自带 4174 个带完整元数据标注的类型声明文件，这是鸿蒙生态相对 Android 的一个隐性优势——**API 知识本身就在本地，不必联网查**。

#### ArkTS 桥接的真实 API 契约（源码实证，模板即以此为准）

以下签名全部取自 `flutter_embedding_debug.har` 的实际源码与官方 `templates/plugin/ohos.tmpl`，**不是文档推测**。生成器的模板必须逐字对齐这一组接口：

```ts
// 官方模板 templates/plugin/ohos.tmpl/src/main/ets/components/plugin/pluginClass.ets.tmpl
import { FlutterPlugin, FlutterPluginBinding, MethodCall, MethodCallHandler,
         MethodChannel, MethodResult } from '@ohos/flutter_ohos';

export default class XxxPlugin implements FlutterPlugin, MethodCallHandler {
  private channel: MethodChannel | null = null;
  getUniqueClassName(): string { return "XxxPlugin"; }            // 必须 == pubspec pluginClass
  onAttachedToEngine(binding: FlutterPluginBinding): void {
    this.channel = new MethodChannel(binding.getBinaryMessenger(), "channel.name");
    this.channel.setMethodCallHandler(this);                      // 传 handler 实例本身
  }
  onDetachedFromEngine(binding: FlutterPluginBinding): void {
    if (this.channel != null) { this.channel.setMethodCallHandler(null); }  // 必须置 null
  }
  onMethodCall(call: MethodCall, result: MethodResult): void {     // 同步返回，不是 Promise
    if (call.method == "getPlatformVersion") { result.success("OpenHarmony"); }
    else { result.notImplemented(); }
  }
}
```

| 契约点 | 真实签名（`har` 源码） | 社区文档常见错误 |
|---|---|---|
| 导入包名 | `@ohos/flutter_ohos` | ❌ `@hw/flutter-bridge` —— 该包**不存在**，在 embedding har 中零命中 |
| 处理函数注册 | `setMethodCallHandler(handler: MethodCallHandler \| null)` | ❌ `setMethodCallHandler(this.handleMethodCall.bind(this))` |
| 方法处理 | `onMethodCall(call: MethodCall, result: MethodResult): void` | ❌ `handleMethodCall(method: string, args?: any): Promise<any>` |
| 响应对象 | `result.success(x)` / `result.error(code, msg, details)` / `result.notImplemented()` | — |
| 参数取值 | `call.args: Any`；`call.argument(key)` **只支持 `Map` 与普通 `Object`**，其他类型抛 `ClassCastException` | 未提及此限制，是运行期崩溃源 |
| Ability 绑定 | `onAttachedToAbility(binding: AbilityPluginBinding): void` / `onDetachedFromAbility(): void` —— **只有这两个方法** | 文档常误写成单个 `onAttachedToAbility` 且无 detach |
| 取 Ability | `binding.getAbility(): UIAbility`；另有 `addOnNewWantListener` / `addOnWindowFocusChangedListener` / `addOnSaveStateListener` | — |
| 流式通道 | `new EventChannel(messenger, name, codec?, taskQueue?)` → `.setStreamHandler(handler: StreamHandler)`；`StreamHandler { onListen(args, events: EventSink); onCancel(args) }`；`EventSink { success(event); error(code,msg,details); endOfStream() }` | 文档常漏 `onCancel` 与 `endOfStream`，导致流不关闭 |
| 平台目录 | `ohos/` | ❌ `harmony/` —— 已过时，当前工具链统一为 `ohos/` |

> **这条契约表本身就是交付物**。它是 M3 生成器模板的唯一依据，也是 `references/plugin-triage.md` 里"如何判断一个插件能否被 T2 覆盖"的判据来源。社区文档可以看思路，但**不能作为代码级依据**——本次已实测验证其中至少 3 处会导致直接编译失败。

#### T0 的三种落地形态（这是"生态优先"能否真正省力的关键）

T0 不是一个动作，而是三种，判定错形态会导致"加了依赖但完全不生效"：

| 形态 | 特征 | 处理 | 例子 |
|---|---|---|---|
| **整合式联合插件** | 上游插件已把 `_ohos` 实现并入主包，`pubspec.yaml` 里 `flutter.plugin.platforms` 已含 `ohos` 字段 | **直接用，零改动** | `fluwx` |
| **未整合式联合插件** | 上游主包有 `platforms` 抽象层，但 ohos 实现在独立包（`xxx_ohos`），未并入 | 追加 git 依赖：`xxx_ohos: {git: {url: ..., path: packages/xxx/xxx_ohos}}`，**主包版本不动** | `image_picker` → `image_picker_ohos` |
| **非联合插件** | 无平台抽象层，原生实现与 Dart 实现耦合在同一包里 | 用 `dependency_overrides` 把整个包替换为社区适配版 | 部分老插件 |

> ⚠️ **`dependency_overrides` 陷阱（必进踩坑库）**：当工程内**没有**版本冲突时，`dependency_overrides` **不会生效**，pub 会静默使用原包。此时必须改用 `pubspec_overrides.yaml`。现象是"改了配置但行为完全没变"，极易误判为桥接写错。判别方法：`flutter pub deps --style=compact` 看实际解析到的源。

T0 判定必须落到 `pubspec.yaml` 实际字段上，而不是包名匹配——包名像"已适配"但 `platforms` 里没有 `ohos` 的包不少。判据优先级：`platforms.ohos.pluginClass` 存在 → 整合式；存在独立 `xxx_ohos` 包 → 未整合式；两者皆无 → 进 T2/T3。

**无法从 Android 侧推断语义时**：生成带 `// TODO(bridge): 语义待确认` 的最小实现，并让该插件的功能点进入"待实测"分类 —— 由设备验证环节判真伪，而不是由模型自我声称完成。

### M4 · 编译修复闭环 `build.mjs` + `parse_errors.mjs` + `build-fixer`

> **服务于阶段 4 · 验证收敛（4a 编译 + 失败回流）。** 核心机制是「指纹命中优先、模型兜底」，让成功率随项目数单调上升。

这是"零人工修复"能不能成立的机制所在。分阶段构建，每阶段独立归一化报错：

```
S1 pub get  → S2 hvigor sync → S3 hvigor assemble → S4 build hap
→ S5 签名 → S6 hdc install → S7 冷启动 → S8 运行时探针
```

**错误指纹化**：把报错归一到稳定 key，而不是匹配整段文本。

```
fingerprint = sha1(stage | error_code | normalized_message | file_pattern)
normalized_message: 去绝对路径、去行号、去随机 hash、去时间戳
```

**指纹 → 修复动作**（`error-fingerprints.jsonl`，声明式，可被脚本直接执行）：

```jsonl
{"fp":"a3f9…","stage":"S3","code":"00308001","pattern":"hvigor.*Module.*not found.*@ohos/flutter_ohos",
 "root_cause":"oh-package.json5 未声明 embedding 依赖或 har 未归集",
 "fix":{"op":"patch_json5","file":"ohos/entry/oh-package.json5","path":"dependencies.@ohos/flutter_ohos","value":""},
 "hits":0,"verified":false}
```

修复动作是**有限的声明式算子集**，不是自由文本：

| 算子 | 用途 |
|---|---|
| `patch_json5` / `patch_yaml` | 配置项写入（依赖、SDK 版本、插件声明、权限） |
| `patch_text` | 精确文本替换 / 正则替换（带唯一性校验，命中多处即拒绝执行） |
| `copy_file` / `write_file` | 模板落地 |
| `run` | 执行确定命令（`ohpm install`、`flutter clean`、签名） |
| `bump_dep` | 依赖版本对齐到支持矩阵内 |
| `add_override` | `dependency_overrides` 锁定适配版本 |
| `escalate` | 交给模型诊断（兜底路径） |

**收敛控制**：每项目最多 N 轮（建议 N=12），同指纹命中 3 次即升级为 `escalate`。每轮产出 `build-log/<stage>.jsonl`。成功修复的新指纹**自动写回指纹库**并标注 `verified:true` —— 第 1 个项目积累，第 10 个项目提速，这是可复现的复利。

**已知高频错误族**（初版指纹库先覆盖，实测再扩）：

- 引擎/embedding 依赖缺失或 har 路径错（`@ohos/flutter_ohos`、`flutter_native_arm64_v8a`）
- debug/release 引擎与 module 混用
- `oh_modules` 缓存陈旧（源码依赖模式下改了 module 不生效）
- ArkTS 编译器约束（`no-any`、`strict` 下的 `any`/`unknown`、`Object` 字面量类型推断）
- `module.json5` 权限缺失 / `reason` 未国际化
- 包名与签名 profile 的 `bundleName` 不匹配
- API 版本低于所用 Kit 能力（`compatibleSdkVersion` 与 API 调用不匹配）
- 三方依赖的 `hvigor` 版本冲突

**两条由实测定下的「高优先级指纹」（直接影响 80% 指标）**

**① `Invalid SDK hash` —— 必现、与业务无关、用参数绕过**

```
现象：Target aot_ohos_asset_bundle failed:
      IconTreeShakerException: ConstFinder failure:
      Can't load Kernel binary: Invalid SDK hash.
      → hvigor ERROR: Error Code: 00308018
根因：aot_ohos_asset_bundle 的 IconTreeShaker 用 host 侧的 dart-sdk
      去校验 dart-sdk-ohos 的构建产物，两边 build ID 不可能一致。
      属 oh-flutter 工具链自身的 SDK 管理缺陷，加入自动签名之前就存在。
```

对应的指纹条目必须是**「加参数」而不是「改代码」**，因为这不是项目的错：

```jsonl
{"fp":"<sha1>","stage":"S4","code":"00308018","pattern":"IconTreeShakerException.*Invalid SDK hash",
 "root_cause":"host dart-sdk 与 dart-sdk-ohos 的 build ID 不匹配（工具链缺陷，非项目问题）",
 "fix":{"op":"run","cmd":"flutter build hap --release --no-tree-shake-icons"},
 "note":"禁止用 patch_text 改项目代码规避；也不可降级为 --debug，release 语义必须保留",
 "hits":0,"verified":true}
```

> **这条决定了验收口径**：`build.mjs` 在 S4 阶段**默认**就带 `--no-tree-shake-icons`，不要等失败再重试——否则每个项目都要多跑一轮 20 秒的 AOT 才失败，10 个项目白烧 3 分钟以上，还会污染指纹命中统计。

**② `ohpm install failed` / `00306053` —— 多半是假性失败**

```
现象：hvigor ERROR: 00306053 Specification Limit Violation
      Error Message: ohpm install failed.
      Try the following: > Verify the Internet connection.
                         > Verify the repository address, package name, and version number.
误导性：报错文案指向网络与仓库地址，实际两者都没问题。
实测：把 hvigor 内部那条命令原样手动执行 ——
      <DevEco>/tools/ohpm/bin/ohpm i --all --target_path <project>/ohos/.hvigor/dependencyMap
      → install completed in 0s 546ms（成功）
      紧接着重跑 flutter build hap，该阶段直接越过。
```

```jsonl
{"fp":"<sha1>","stage":"S3","code":"00306053","pattern":"ohpm install failed",
 "root_cause":"hvigor 生命周期钩子内调 ohpm 的上下文异常；仓库与网络通常正常",
 "fix":{"op":"run","cmd":"<DevEco>/tools/ohpm/bin/ohpm i --all --target_path <proj>/ohos/.hvigor/dependencyMap"},
 "note":"重试后仍失败，才按真实原因排查：overrides 指向的 har 是否缺失、oh_modules 是否陈旧",
 "hits":0,"verified":true}
```

> **为什么值得单列**：这条报错文案（"Verify the Internet connection"）会把人往错误方向带很久。**先无条件重跑一次 ohpm，再谈诊断**——这是最高性价比的一条修复算子。

**`compatibleSdkVersion` 不可猜**

这个字段的坑在于**报错信息与真实原因距离极远**，靠试错会撞很多次：

| 试过的值 | 报错 | 说明 |
|---|---|---|
| `"5.1.0(18)"` | `18 cannot be lower than 24` | 低于工具链下限 |
| `"5.0.5(24)"` | `00303083` 不匹配 | API 号对了，但**版本名与 API 号的组合**不对 |
| `"6.1.1(24)"` | 通过 | 从 `sdk-pkg.json` 读出 |

正确做法是**读**而不是**试**：

```bash
# DevEco SDK 目录下的 sdk-pkg.json 里就有权威的 version/apiVersion 组合
cat <DEVECO_SDK_HOME>/<api>/<module>/sdk-pkg.json
```

对应算子不用 `bump_dep`，而应新增一个 **`read_sdk_version`**：从 `sdk-pkg.json` 取 `(version, apiVersion)` 二元组写入 `build-profile.json5`。**猜兼容组合一定会撞**，这条要写进 `patch_ohos.mjs` 的实现约束。

### M5 · 真机/模拟器验证 `verify_device.mjs` + `device-verifier`

> **服务于阶段 4 · 验证收敛（4b 冷启 + 4c 功能探针）。** 这里同时承担 R10 的兜底：所有 `confidence: medium` 的 L2 映射必须在此逐条真机裁决。

**目标：把"编译通过、真机不可用"从不可见变成可拦截。**

> **这一节的关键前提已在模拟器上实测通过，不是纸面推演。** 在一个 Flutter 鸿蒙应用运行于模拟器时执行 `uitest dumpLayout`，成功穿透 Flutter 自绘层，取到 `XComponent → root → View → View → View → View → Header("Flutter Demo Home Page") / Text / Text / Button` 共 **51 个语义节点**。这意味着「按控件树遍历 + 与功能清单对齐」的自动探针路线成立。同一轮还验证了 `hilog -x -T Flutter` 可过滤、`snapshot_display -f /data/local/tmp/x.jpeg` 可出图（1280×2832）、`bm dump -n <bundle>` 可读应用信息 —— 即 M5 的四个观测手段全部可用。

验证协议（`verification-protocol.md`）：

1. **安装与冷启动**：`hdc install` → `hdc shell aa start` → 5s 内进程存活、无 `Fault`/`Crash` 日志。
2. **日志免疫检查**：抓 `hilog`，按模式拦截运行时异常——`MissingPluginException`、`ChannelError`、ArkTS `TypeError`/`ReferenceError`、`jscrash`、`AppFreeze`。**命中即该功能点判失败**（即使 UI 看起来正常）。
3. **页面可达性遍历**：`uitest dumpLayout` 拿控件树 → 按可点击节点广度遍历 → 每页 dump + 截图 + 与功能清单页面路由对齐。产出"可达页面集合"。
4. **能力点探针**：对每个 `capability_callsite`，优先走项目自带的 `integration_test`（鸿蒙下 `flutter drive --target=... --platform=openharmony` 可用）断言；无测试的项目用注入式探针页（在 debug 构建挂一个隐藏诊断页，逐项调用并回显成功/失败/耗时）。**探针只加在 debug 变体，不污染 release 产物**。
5. **性能基线**（附加项，不进验收指标但用于发现"能跑但很慢"）：首帧时间、滚动丢帧、内存峰值。
6. **留证**：每功能点一份 `{截图, hilog 片段, dumpLayout, 判定}`，可被验收方逐条复核。

`device-verifier` 负责判读这些证据并输出结构化结论，对失败项给出**归因分类**（编译期漏检 / 桥接语义错 / 权限缺失 / Kit 能力不支持 / 设备环境问题），回流给 M4 或 M3。

**环境侧硬约束（实测）**：ohos-3.22 及以上版本**必须用 ARM Mac 的 ARM 模拟器**，X86 模拟器不可用；若在 X86 上遇到闪退，可删除 FAB 或经 `ohos/entry/src/main/resources/rawfile/buildinfo.json5` 关闭 `enable_impeller` 来临时绕过。本机模拟器为 arm64 / API 26，符合要求。这条要写进 `env-matrix.md` 并在 `doctor.mjs` 中做前置判断。

### M6 · 知识库 `references/`

> **服务于全部四个阶段。** 每个阶段都有自己的知识依赖，这里按阶段归档。

| 文件 | 内容 | 维护方式 |
|---|---|---|
| `env-matrix.md` | Flutter-ohos 版本 × DevEco × SDK API × 支持状态；本机已验证组合（3.47.7/3.47.9-ohos × DevEco API26）；ohos-3.22+ 必须 ARM 模拟器 | 每次环境变更追加 |
| `pitfall-catalog.md` | 每个踩坑一条：现象 / 复现条件 / 根因 / 判别方法 / 修法 / 是否可自动化 | 只允许"已实测"的条目进入 |
| `ohos-project-anatomy.md` | `ohos/` 工程逐文件职责 + 必改点清单 | 按 SDK 版本分节 |
| `plugin-triage.md` | 四型判定的可执行规则（含误判反例） | 随分型器迭代 |
| `arkts-bridge-contract.md` | ArkTS 桥接真实 API 契约表，逐字取自 embedding har 源码与官方模板 | 随 SDK 版本升级同步 |
| `capability-map/` | 能力映射 YAML + ArkTS 片段模板 | 按 Kit 分类扩充 |
| `error-fingerprints.jsonl` | 指纹 → 修复动作 | 自动累积 |

**知识库准入原则**：`pitfall-catalog` 只收"我们在真机上亲自踩到并修好"的条目。**现成材料一律不作为代码级依据**——已实测发现至少 3 处流传较广的写法会直接导致编译失败（详见附录 A）。正确做法是：外部材料只用来**发现线索**（"这类问题大概长什么样"），结论必须回到 embedding har 源码、官方模板、真机行为三处之一去确认。

**首批必收踩坑条目（已实证，可直接落库）**：

| 现象 | 根因 | 判别 | 修法 |
|---|---|---|---|
| `Error while initializing the Dart VM` | 引擎产物源配置错误 / cache 污染 | 看首次出现时机（换 SDK 后） | `export FLUTTER_STORAGE_BASE_URL=https://flutter-ohos.obs.cn-south-1.myhuaweicloud.com` → 删 `bin/cache` → `flutter clean`。**注意**：官方推荐值现为 `https://storage.flutter-io.cn`（国内镜像），见附录 B.3 |
| `ohpm ERROR: missing: xxx_ohos@./ohos/har/xxx.har` | har 尚未生成就被依赖 | 检查 `ohos/har/` 是否为空 | 先跑一次 `flutter run`/`flutter build` 生成 har，再 `ohpm install` |
| MatePad 上不全屏 | `deviceTypes` 缺 `tablet`；且配置有安装缓存 | 看 `module.json5` 与是否重装过 | 补 `deviceTypes: ["default","tablet"]` 并**卸载重装**（改配置不重装不生效） |
| 改了 Flutter module 源码但宿主不生效 | 源码模式下 `oh_modules` 缓存陈旧 | `ln -s` 目标是否指向正确 | 清 `oh_modules` 重装依赖 |
| 纯命令行首次构建卡在签名 | `~/.ohos/config` 不存在，而 `hap-sign-tool` 不能创建父目录 | `ls ~/.ohos/config` | 先手动建目录（`chmod 700`），或跑一次 DevEco 保存签名配置 |
| `call.argument(key)` 运行期抛 `ClassCastException` | 传入的不是 `Map`/普通 Object | 抓 hilog 定位 | ArkTS 侧显式收敛参数类型后再取 |
| 混合开发跳转到 Flutter 页白屏 | 未用 `FlutterEntry` + `FlutterView` + `FlutterPage({viewId})` 三件套 | 看路由跳转实现 | 按三件套接入，`viewId` 由 `FlutterManager` 分配 |
| **E1** `fvm install ohos/3.47.9-ohos-1.0.0` 装不上 | fvm fork 版本标识绑分支名，tag 不在分支列表 | `fvm list` 无该条目 | 手动 `git clone --depth 1 --branch <tag>` 到 `~/fvm/versions/<别名>/` |
| **E2** `bin/flutter --version` 卡在 `Resolving dependencies...` | `flutter_tools/pubspec.yaml` 有 SSH URL（`git@atomgit.com:...`） | `grep "git@" packages/flutter_tools/pubspec.yaml` | 改 HTTPS 后重跑。3.47.9 已修，dev 通道仍可能复现 |
| **E3** `No Hmos SDK found. Try setting HOS_SDK_HOME` | SDK 路径未配 / 填深一层（`sdk/default` 而非 `sdk`） | `flutter config --list` | `flutter config --ohos-sdk $TOOL_HOME/sdk` |
| **E4** `pub get` 建议装"Flutter 3.47.6"但装不了 | 提示的是**上游官方**版本号 | 看报错里的 `Try using the Flutter SDK version` | 换满足约束的 ohos 分叉版本（按 `dartSdkVersion` 对照：3.47→Dart 3.13） |
| **E5** 产物名/签名逻辑对不上 | hap 路径随 flavor 变化 | 读 `project.dart:1375-1393` | macOS：`entry/build/{flavor}/outputs/{flavor}/entry-{flavor}-signed.hap`；Windows：`entry/build/default/...`；未配签名时期待的是 `unsigned.hap`，配了才是可安装的 `signed.hap` |

---

## 六、子智能体编排

**4 个角色**，每个只做一件事，通过文件契约交接（不靠上下文口口相传，保证可重入与可审计）。

**按四阶段看，谁管哪一段很清楚**：

| 阶段 | 1 环境就绪 | 2 形态判定 | 2′ 脚手架 | 3 桥接生成 | 4 验证收敛 |
|---|---|---|---|---|---|
| 谁执行 | 主 Skill 直接跑 `doctor.mjs`（**不派 subagent**，上下文太短不值得） | `scaffold-engineer` | `scaffold-engineer` | `bridge-generator` | `build-fixer` ↺ + `device-verifier` |

> **为什么阶段 1 不设子智能体**：它是一次性、线性、几十秒的探测，派一个 subagent 的上下文重建开销比任务本身还大。**"该拆的拆，不该拆的别硬拆"**——这条同样适用于后面的模块划分。

| 子智能体 | 职责 | 服务阶段 | 输入 | 输出 | 权限 |
|---|---|---|---|---|---|
| `scaffold-engineer` | 扫工程、分型、定路径、脚手架、Ability、build-profile、签名前置、权限、har 归集校验 | **2 + 2′** | 工程目录、`env-matrix` | `project-graph.json`、`triage.json`、`migration-plan.json`、`ohos/` 工程 | 写 `ohos/` 与配置 |
| `bridge-generator` | 原生调用面提取、API 映射、T0 换源、T2 桥接生成、注册 | **3** | `triage.json`、`native-surface.json`、能力映射表 | 插件 `ohos/` 实现 + pubspec 补丁 | 写插件目录与 pubspec |
| `build-fixer` | 分阶段构建、指纹匹配、声明式修复、沉淀 | **4a** | 构建日志、指纹库 | 修复补丁 + 更新后的指纹库 | 全局写（受算子白名单约束） |
| `device-verifier` | 安装、遍历、探针、日志判读、归因 | **4b–4d** | 已安装应用、功能清单 | `verification-report.json` + 留证 | 设备操作 + 只读代码 |

### 为什么砍掉 `migration-planner`

原方案有 5 个角色，其中 `migration-planner`（扫工程、分型、定路径）被合并进 `scaffold-engineer` 的前半段。三条理由：

1. **官方 `task` 工具才是 subagent 的唯一派发通道**（`packages/opencode/src/tool/task.ts`），每次派发都是一次独立的上下文构造。角色越细，**上下文重建开销越大**，而"扫描 + 分型 + 规划"这三步共享同一份工程事实，拆开反而要重复读一遍工程。
2. **规划本身不是隔离需求**。真正的上下文隔离诉求在"生成大量 ArkTS 代码"（`bridge-generator`）和"读海量构建日志"（`build-fixer`）——这两个才需要把噪音挡在主会话之外。
3. **DevEco Code 的 `Plan` 模式**本身就能承担"先出方案再执行"的编排，不需要一个专门 subagent。

### 子智能体定义格式（官方 `agent.ts` schema 实证）

文件放 `agents/<name>.md`，YAML frontmatter 字段来自 `packages/core/src/v1/config/agent.ts`：

| 字段 | 类型 | 说明 |
|---|---|---|
| `description` | string | **何时使用**该 agent 的描述，主 agent 据此决定是否派发 |
| `mode` | `subagent` \| `primary` \| `all` | 我们用 `subagent` |
| `hidden` | boolean | 从 `@` 补全菜单隐藏（仅 `mode: subagent` 有效） |
| `model` / `variant` / `temperature` / `top_p` | — | 可选，模型覆盖 |
| `steps` | positive int | **单次运行最大迭代轮数**，超限强制转纯文本回复。对 `build-fixer` 这类循环角色是关键护栏 |
| `permission` | object | 工具级权限（取代已废弃的 `tools`） |
| `prompt` | string | 系统提示（也可直接写在 frontmatter 下方的正文） |
| `color` | hex 或主题名 | UI 显示 |

示例（`agents/build-fixer.md`）：

```markdown
---
description: Flutter 鸿蒙构建失败时使用。负责分阶段构建、错误指纹匹配与声明式修复；纯语义问题才升级到模型诊断。
mode: subagent
hidden: true
steps: 24
permission:
  edit: allow
  bash: allow
  webfetch: deny
---

你是 Flutter 鸿蒙构建修复专家。按 S1–S8 分阶段执行……
```

编排主流程（`SKILL.md` 中固化）：

```
doctor → scan → plan → scaffold → triage → bridge
   → [build → parse → fix]^N  ──成功──→ install → verify
                                     └─失败─→ 归因回流（M3/M2/M4）
   → 生成项目级迁移报告（编译结论、功能完备度、缺口清单、留证索引）
```

**质量门禁**（任一不满足即不允许声称"迁移完成"）：

- G1 `flutter analyze` 无新增 error
- G2 `flutter build hap --release --no-tree-shake-icons` 退出码 0，产物存在且签名校验通过（SPKI 公钥比对）
- G3 `hdc install` 成功且冷启动无崩溃
- G4 功能清单中"已确认可用 + 已显式降级"占比 100%（不允许"未知"状态残留）
- G5 工作区无未标记的文件变更（证明零人工修复）

---

## 七、基准集与评测体系

### 7.1 基准项目构造（`benchmarks/projects.yaml`）

10 个项目，按插件复杂度分层，**必须覆盖验收要考察的能力面**：

| 层 | 数量 | 特征 | 考察点 |
|---|---|---|---|
| L1 轻量 | 3 | 纯 Dart 为主，≤3 个插件 | 脚手架/Ability/签名链路正确性 |
| L2 中等 | 4 | 4~10 个插件，含存储/网络/设备信息 | T0 换源 + T2 生成的主战场 |
| L3 重量 | 2 | 含相机/文件/定位/权限/推送 | 权限映射 + Ability 上下文 + EventChannel |
| L4 混合开发 | 1 | Flutter module 嵌原生宿主 | `.har` 产物链路 + `FlutterManager` 集成 |

来源优先级：开源真实应用（MIT/Apache，10K 行量级）> 社区示例工程裁剪 > 自建样板。

**自建样板是必要的**：开源工程未必覆盖某些关键能力（如来电状态、蓝牙、NFC）。建议允许自建 2~3 个专门工程的定位是"补能力覆盖"，其行数明确小于 10K，且在报告中单列，**不计入 80% 统计分母**，避免指标虚高质疑。此点需评审确认（决策点 D3）。

**G6 豁免只开放两类原因，且都必须逐条归因。** `upstreamAnalyze.status=errors` 的成员不得进分母，除非 `analyzeWaiver` 能证明每条 error 都与鸿蒙适配无关：

| cause | 必填字段 | 判定 |
|---|---|---|
| `platform-delta` | `platformDeltaErrors` | 等于 `libErrors`（全部是 `TargetPlatform.ohos` 缺口） |
| `toolchain-drift` | `patterns[]`，每条含 `pattern / count / why / rerun` | `Σcount === libErrors`；每条给出可复跑命令 |

只有一句「整体豁免」、合计对不上、缺复跑命令，`benchmark_audit.mjs` 一律判 problem。
审计与测试友好度的 analyze 因子共用同一个 `analyzeWaiverState()`，避免「审计放行、打分不认」的两套口径。

### 7.2 评测自动化

`eval_report.mjs` 输入所有 `results/<run-id>/`，输出：

```jsonc
{
  "run_id": "2026-12-15T10:00",
  "sdk": { "flutter": "3.47.9-ohos-1.0.0", "api": "26.0.0" },
  "projects": [
    { "name": "app_a", "loc": 10420, "build_ok": true, "install_ok": true,
      "features_total": 47, "features_ok": 39, "features_degraded": 5,
      "features_failed": 3, "completeness": 0.830,
      "manual_edits": 0, "fix_rounds": 6, "duration_min": 41 }
  ],
  "summary": { "build_success_rate": 0.90, "avg_completeness": 0.842,
               "manual_edits_total": 0, "fingerprint_reuse_rate": 0.71 }
}
```

**可复现性要求**：固定项目 commit、固定 Flutter/SDK 版本、固定签名材料，一条命令重跑全部 10 个项目。验收方可以自己跑一遍 —— 这一点比报告里写"我们做到了 90%"更有说服力。

三处**最容易让复现失败**的细节（本轮实测确认，必须显式固化进 `benchmarks/`）：

| 细节 | 风险 | 固化方式 |
|---|---|---|
| `.fvmrc` 里的 SDK 别名 | 本机自建别名（如 `nutpi`）在别人机器上不存在，`fvm install` 直接失败 | `.fvmrc` 统一用标准别名（`ohos` / `flutter_ohos`），并在 `projects.yaml` 里同时记录 `frameworkVersion`（权威）而非别名 |
| SDK 的 `repositoryUrl` | SSH 形式会让 `flutter_tools` 依赖解析失败（附录 B.6 E2） | `doctor.mjs` 检查并报告；`benchmarks` 只选用 HTTPS 来源的 SDK |
| 签名材料 | `~/.ohos/config` 是按机器生成的，不可随仓库分发 | 记录"需本机执行一次自动签名"作为前置步骤，而非假定材料已存在 |

---

## 八、里程碑（7.5 周）

| 周次 | 日期 | 推进到哪个阶段 | 交付 | 完成判据 |
|---|---|---|---|---|
| W1 | 11/01–11/08 | **阶段 1 打通** + 阶段 2/3 基建 | M0 环境探针 + 基准集冻结 + 评测骨架 + 知识库四源核实 + API 索引基建 + 判据核实 | ① **阶段 1 闸门通过**：在一个空 Flutter 工程上 `build hap --release --no-tree-shake-icons` → `hdc install` → 冷启成功（这条过了，后面所有失败都与环境无关）；② `references/criteria-sources.md` 落盘（每条判据的出处 + 独立核实方式 + 日期）；③ 8 条检索约束与 5 个适配必要性维度**全部写成 `triage_plugins.mjs` 可执行断言 + 负向单测**；④ 10 个项目选定并打快照；⑤ `doctor.mjs` 九类检测全覆盖 + **5 项 ★ 判据自研**；⑥ `eval_report.mjs` 能出空跑报告并测出**当前基线**（大概率接近 0%）；⑦ **API 20 SDK 到位**（D5b）；⑧ **`build_api_index.mjs` 跑通，4174 个 `.d.ts` 索引成 4 个文件**；⑨ **D11 实测完成**（宿主 5 个内置工具对 Flutter 是否可用） |
| W2 | 11/09–11/15 | **阶段 2 打通** | M1 扫描（应用工程视角）+ M2 脚手架 + **中文语义桥初版** | ① **每个依赖都有结论**：3 个 L1 项目跑完判型，`triage.json` 里 **100% 依赖有 type + evidence，零"未判定"**；② **纯 Dart 判定准确性抽检**：人工复核 20 个被判 T1 的库，误判率 ≤ 5%（这是最省人日也最易判错的一环）；③ 3 个 L1 项目零人工达到 `build hap` 成功；④ `names.zh.json` 覆盖 6 能力族约 120–200 条；⑤ `triage_plugins.mjs` 负向单测全绿 |
| W3 | 11/16–11/22 | **阶段 3 打通（MVP）** | M3 原生调用面提取 + T2 桥接生成（存储/路径/设备/网络 4 族） | ① `native-surface.json` 能完整提取 4 族插件的通道名/方法/系统 API 调用（漏检率可数）；② 4 个 L2 项目中至少 2 个编译成功；③ **语义映射 L1/L2/L3 三级分类在生成结果中可见，且 L2 全部带 `// TODO(bridge)`** |
| W4 | 11/23–11/29 | **阶段 4a 打通** | M4 编译修复闭环 + 指纹库首批 | L1/L2 全 7 个项目编译成功；指纹命中率 ≥ 50%；**每次修复都能归因到具体阶段** |
| W5 | 11/30–12/06 | **阶段 4b–4d 打通** | M5 设备验证 + 功能探针 | 编译成功的项目均产出功能完备度数字；L3 进场；**所有 `confidence: medium` 的桥接条目完成真机裁决**（这一步做完，L2→L1 或 L2→L3 的归属才确定） |
| W6 | 12/07–12/16 | **四阶段全量压测** | 全量压测 + 指标冲刺 | 10 项目全量跑 ≥ 3 轮，编译成功率 ≥ 80%、完备度 ≥ 80%、人工修复 0；**API 20 与 API 26 双环境各跑一轮** |
| W7 | 12/17–12/23 | 收尾 | 文档、演示、提交 | README/使用指南/评测报告/演示录像齐备 |

**排期按阶段推进，不按模块推进**，这是本排期最实质的一点。若按"逐个模块做完"排，就变成"**每个阶段在某一周内打通端到端**"。区别在于：**只有打通才能知道下一阶段真正的难度**——比如阶段 2 的判型准不准，不跑到 3 个项目的 `build hap` 就看不出来；阶段 3 的映射对不对，不装机冷启就看不出来。**按模块做完了 5 个脚本却一次没跑通全链路，是这类项目最常见的翻车方式。**


**关键节点风险**：W4 结束若编译成功率 < 50%，则 W5 起降级策略从"追求完备度"切换为"保住编译成功率 + 缺口显式化"，并把资源集中在 T2 生成器的 Top 5 能力族上。

**W2 语义桥是硬前置**：`names.zh.json` 若不到位，T2 生成器只能处理"英文关键词能直接命中"的插件——而现实里用户和社区插件文档大量使用中文能力名。这 2 人日**不能压缩到 W3 之后**，否则 W3 的 T2 MVP 会退化成"只会处理 path_provider 这一类的玩具"。

**四阶段拆分带来的两处工作量变化**

| 变化 | 影响 | 为什么值得 |
|---|---|---|
| **阶段 1 增加"空工程闸门"**（W1 第 ① 项） | +0.5 人日 | 这一条把"环境问题"和"迁移问题"彻底切开。**没有它，阶段 4 的每个失败都要重新排一次"是不是机器的问题"**，实际浪费远大于 0.5 人日 |
| **阶段 2 增加"纯 Dart 判定抽检"**（W2 第 ② 项） | +0.5 人日 | T1 判对是省人日最多的一步，但判错（把插件当纯 Dart、或把纯 Dart 当插件）两个方向都亏。抽检 20 个库的成本很低，**能提前发现判定链定义是否有漏洞** |
| 原 W1–W5 的"逐模块交付"改为"逐阶段打通" | **总量不变** | 不是加活，是换了验收粒度：**每周结束时必须有一个端到端跑通的阶段**，而不是"某个脚本写完了"。后者无法证明任何事 |

**工作量口径说明**

方案不靠"复用现成实现"省时间，而是靠**判据前置**省时间。这个区别要讲清楚，因为它决定排期的可信度：

| 工作 | 我们做的是什么 | 人日影响 |
|---|---|---|
| `doctor.mjs` 的检查项 | 九类覆盖面（架构/磁盘/JDK/Flutter/DevEco/工具链/环境变量/镜像源/网络），**检测逻辑全部 `.mjs` 自研**，并额外补 5 项验收关键判据 | **省 1–2 人日**，省的是"穷举该查什么"的思考时间；**编码量不减** |
| `triage_plugins.mjs` 的判定 | 8 条检索约束 + 5 个适配必要性维度写成**可执行断言 + 负向单测** | **省 2–3 人日**，省的是"踩坑才发现该查什么"；**代价是每条都要写负向单测**，否则判据只是字符串 |
| ArkTS 三接口契约 | 以 **embedding har 源码为权威**，官方模板作第二证据链 | **省 0.5–1 人日**，省的是交叉验证的搜索成本；契约本来就要从 har 源码读 |
| **语义映射（唯一不可替代的部分）** | `api-index` + `names.zh.json`，无任何现成能力可借 | **工作量不变**，仍是 W1/W2 的硬投入 |
| **判据核实** | 每条判据走四源核实（har 源码 / SDK `.d.ts` / 工具链源码 / 本机实测），结果落 `criteria-sources.md` | **增加 2–3 人日**。**这是判据可信的必要成本**——不核实，等于把别人的错误变成自己的错误 |

**净效果：约省 3–5 人日，但 7.5 周的排期不缩短**。理由：省下的时间全部投入到语义映射（R10 是最大风险）和基准集压测上。**若希望缩短工期可讨论压到 6.5 周，但建议不缩**——80% 指标的达成难度不会因为"少写了几段探测逻辑"而降低。


---

## 九、风险与对策

| # | 风险 | 影响 | 对策 |
|---|---|---|---|
| R1 | flutter_ohos 生态覆盖不足，长尾插件无法自动桥接 | 完备度不达标 | 四型分型把"不可覆盖"显式化；T3 降级为可诊断空实现；选取基准集时控制 L3 的插件长尾深度 |
| R2 | 80% 指标依赖基准集，存在"挑简单的"质疑 | 验收公信力 | 项目清单与功能清单在 W1 冻结并公示快照；分层次公示各层成功率，不只报总分 |
| R3 | 真机资源不足（仅模拟器） | 无法证明"真机可用" | 至少 1 台 API 20 真机 + 1 台 API 26 设备；本机模拟器（arm64）先跑通链路。**另有一处已确认的缺口**：本机 DevEco 只装了 API 26（`sdk-pkg.json` 显示 `apiVersion: 26 / HarmonyOS 26.0.0`），**没有 API 20（HarmonyOS 6.0.0）SDK**，因此"6.0.0 及以上"当前无法在本机做编译验证，需先下载 API 20 SDK（决策点 D5 要一并确认） |
| R4 | 签名依赖华为账号与自动签名 | 链路断在最后一步 | **可控性高于预期**：SDK 已内置纯 Dart 实现的完整自动签名 `AutoSigner`（`signing/` 11 个文件共 4304 行），在 `hvigor.dart:497/673`、`ohos_builder.dart:409/563` 四处被 `ensureOhosSignedInfo` 自动调用，**`flutter build hap` 会自动完成签名，我们不需要自研**。流程含：项目/工具链检查 → AGC 浏览器 OAuth 登录（token 加密复用，不必每次登录）→ team 解析 → 设备预检 → 材料复用判定（有效则直接复用，只重写 `build-profile.json5`）→ P12/CSR → 证书上传下载（带 sha256 校验）→ 设备注册 → provision 申请下载 → profile↔cert↔keystore 三方一致性校验 → 加密密码写入。剩余真实风险收窄为三点：① 必须中国大陆实名认证的 AGC 账号；② 纯命令行无浏览器时首次登录需人工介入一次；③ 精装服务（atomic service）不支持自动签名 |
| R5 | ~~官方 Agent 运行环境规范未公开~~ **（该风险不成立）** | — | **该风险不成立**。宿主确定为 **DevEco Code**（`@deveco/deveco-code`），基于开源 OpenCode 扩展，Skill / 子智能体 / MCP / Plugin 规范全部公开且有源码可查：`docs/skill-authoring.md`（Skill 存放与 frontmatter 规范）、`packages/core/src/v1/config/agent.ts`（subagent schema）、`packages/opencode/src/tool/skill.ts`（加载逻辑与 `DevEcoRequiredSkills` 门槛）。方案已按官方规范定稿（附录 C） |
| R6 | 时间仅 7.5 周，范围过大 | 交付不完整 | W1 即冻结范围；M0–M4 是必达项，M5 的自动化遍历可降级为"探针 + 手工确认截图"；性能基线列为可选 |
| R7 | 模型在 ArkTS 语法上不稳定 | 反复编译失败 | 结构由脚本模板保证；生成后立即做语法校验；ArkTS 严格模式约束沉淀进模板而非提示词 |
| R8 | **`Invalid SDK hash` 导致 `build hap --release` 必失败** | **直接击穿验收第 1 条（编译成功率）**，且容易被误判为"我们的适配没做好" | **已定位、已绕过、需登记**。这是 oh-flutter 工具链**自身**的 SDK 管理缺陷：`aot_ohos_asset_bundle` 的 `IconTreeShaker` 用 host `dart-sdk` 校验 `dart-sdk-ohos` 的产物，build ID 必然不一致。**本机实测**：`flutter build hap --release` 报 `00308018`；加 `--no-tree-shake-icons` 后 **45.6s 构建成功，产出 24.4MB signed hap**。对策：S4 阶段默认带该参数（见 §M4 指纹①）。**残余风险**：若评审方要求"图标 tree-shaking 也必须生效"，则需向 oh-flutter 上游提 issue 或自建 patched_sdk，**这是超出本课题范围的工具链改动**，需在 D8 中明确 |
| R9 | 现成材料里存在未标注的过期结论，照抄会误导实现 | 设计与实现走偏 | 本方案已建立四源核实与"结论→依据"台账（附录 A/B/A.4）。**任何新入库结论必须标注来源与核实方式** |
| R10 | **语义映射错但编译通过** —— Android 与鸿蒙 API 名对得上、类型也不报错，行为却是错的 | **直接击穿"功能完备度"**，且比编译失败更危险：编译失败会暴露，行为错误不会 | **已有实测案例**：Android `TORCH_MODE_ON=1`（手电筒常亮）vs 鸿蒙 `FLASH_MODE_OPEN=1`（拍照闪光），**数值相同、语义不同**。按数值映射会生成"编得过、跑起来是错的"代码。对策：① 语义映射分 L1/L2/L3 三级，L2 强制在代码里写 `// TODO(bridge)`；② M5 设备验证逐条裁决 `confidence: medium` 条目；③ **禁止任何"按数值/按同名字符串"自动对齐的启发式**，必须经语义表确认 |
| R11 | **判据本身可能是错的**（这是本方案最本质的风险：判据错不会报错，只会安静地生成错误代码） | 判据错 → 分型错 → 生成错 → 直接击穿验收 | 三条对策：① 每条判据必须过 **四源核实**（har 源码 / SDK `.d.ts` / 工具链源码 / 本机实测），核实结果与方式写入 `references/criteria-sources.md`——**这是判据可信的凭证，也是本风险的唯一有效缓解**；② 每条判据配一个**负向单测**（故意构造该判据本应拒绝的输入），判据写错则测试红；③ **禁止把"看起来权威的第二手文档"当一手证据**——已记录 3 次因此翻车：把一篇写得很确定的文档当成实测结论（fvm 装不了 tag）、把一个仓库的检索结果当成全域（官方覆盖范围误判）、把组织名的字面相似当成身份 |

---

## 十、需要评审确认的决策点

请在评审时明确以下几项，它们会实质改变工作量和验收结论：

> **拍板优先级**（按对交付形态的影响排序）：
>
> | 优先级 | 决策点 | 为什么最急 | 状态 |
> |---|---|---|---|
> | **P0 阻塞** | **D1**（基准集） | 不拍板则 W1 无法启动、验收分母无法确定 | ⏳ 待拍板 |
> | **P0 阻塞** | **D8**（构建参数 `--no-tree-shake-icons`） | 不拍板则验收第 1 条在当前 SDK 上无法达成 | ⏳ 待拍板 |
> | **P1 影响指标** | D2（换源是否计入）、D4（完备度口径）、D5b（API 20 SDK）、D6（真机） | 影响 80% 能否达成 | ⏳ 待拍板 |
> | **P2 需知悉** | D7（四源核实）、D9（落盘）、D10（RequiredSkills）、D11（宿主 5 工具） | 不影响启动，但会影响实现形态 | ⏳ 待确认 |

**D1（最关键）· 基准项目清单由谁提出、何时冻结？**
建议：由我方按 7.1 的四层结构提出 10 个项目清单 + commit + 期望功能清单，W1 结束前提交评审确认并公示快照。此后不再变动。
→ 需要确认：是否接受"我方提议 + 评审冻结"的模式，还是由主办方指定项目。

**D2 · 用社区已适配插件替换上游版本（T0 换源），是否计入"功能完备"？**
建议：计入，但需在报告中标注"经换源替换"的项目数与插件数。
→ 这是成功率能否达到 80% 的最大单一变量。若不允许换源，则所有插件都要自建桥接，工作量与风险成倍上升，80% 目标需要重估。

**D3 · 是否允许自建 2~3 个样板工程补足能力覆盖？**
建议：允许，但明确其规模 < 10K 行，且**不计入 80% 统计分母**，在报告中单列。

**D4 · 功能完备度的判定依据是否接受"静态功能清单 + 真机自动化探针"？**
建议：接受，并把清单在 W1 冻结，探针留证（截图 + hilog）供复核。

**D5 · 交付的运行环境 + API 20 SDK 如何获取？**
5a. **宿主已明确**
→ **宿主确定为 DevEco Code**，规范已源码级核实（附录 C）。原"框架无关（Python 脚本 + Markdown 知识）"的写法**已废弃**：脚本改为 Node `.mjs`，Skill 落盘位置按官方规范定稿。跨框架兼容（WorkBuddy / Claude Code）保留为附加能力，不再是设计约束。残留待定项转为 **D9（交付形态）** 与 **D10（是否进入 `DevEcoRequiredSkills`）**。

5b. **本机只有 API 26 SDK，缺 API 20（HarmonyOS 6.0.0）**。验收原文写"支持 HarmonyOS 6.0.0 及以上"，而我们当前只能在 26 上验证。需要确认：是我们在 W1 自行下载 API 20 SDK（需确认下载源与授权），还是由主办方提供已装好 API 20 的环境。**这条不确认，则"支持 6.0.0+"无法自证。**

**D6 · 真机资源**
能否提供 API 20 与 API 26 各一台真机（或长期可用的云真机）？仅有模拟器时，"真机踩坑经验"这一条价值的证明力会明显下降。

**D7 · `references/` 的知识准入是否接受"四源核实"标准？**
建议：接受。即外部材料只作线索来源，任何进入 `references/` 的代码级结论必须通过"embedding har 源码 / 官方模板 / 工具链源码 / 真机实测"四者之一的确认。本次已据此剔除 3 处会导致编译失败的伪知识（附录 A.1）。
→ 这条会影响 `references/` 的体积（会更薄），但直接决定交付物是否"可信"。

**D8（必须拍板）· 验收构建命令是否统一带 `--no-tree-shake-icons`？**

背景：本机实测确证 `flutter build hap --release` 在当前 oh-flutter 3.47.9 上**必失败**，报 `Invalid SDK hash`（§九 R8）。这是工具链 SDK 管理缺陷（host `dart-sdk` 校验 `dart-sdk-ohos` 产物），**与迁移适配能力无关**；加 `--no-tree-shake-icons` 后 45.6s 成功产出 24.4MB signed hap。

三个选项：

| 选项 | 做法 | 代价 | 影响 |
|---|---|---|---|
| **A（建议）** | 验收链路统一用 `build hap --release --no-tree-shake-icons`，并在报告中明确说明原因与证据 | 产物体积略增（未做图标 tree-shaking） | 验收指标测的是**适配能力**，不被工具链缺陷污染；需评审方书面认可这个参数 |
| B | 坚持不带该参数，由我方绕过（打 patched_sdk 或向上游提 issue 等修复） | 需改动 oh-flutter 工具链本体，**超出课题范围**，且修复时间不可控 | 风险极高，7.5 周内大概率不可行 |
| C | 验收改用 `--debug` 构建 | — | **不接受**：debug 与 release 的 AOT 路径完全不同，等于不验证真实交付形态 |

→ 需确认：**是否接受选项 A**。若不接受，则必须同时接受"编译成功率这一项在当前工具链上无法达标"这一事实，或由主办方提供已修复该缺陷的 SDK 版本。

**D9 · Skill 的交付形态与落盘位置**

宿主确定为 DevEco Code 后，Skill 有三种合法存放位置（附录 C.1），必须选一个作为主交付：

| 选项 | 位置 | 优点 | 缺点 |
|---|---|---|---|
| **A（建议）** | `.agents/skills/flutter-ohos-expert/`（project 级，Codex 原生、DevEco Code 亦扫描） | 随基准集仓库分发，验收方 clone 即用；Codex 原生扫描路径，DevEco Code 亦扫描 | 需在目标工程里也放一份（或通过 `skills.paths` 指向）；Claude Code 需复制到 `.claude/skills/` |
| B | 仓库根目录独立 `SKILL.md` | 通用性好，Claude Code 也能加载 | **不在 DevEco Code 默认扫描路径**，需配置 `skills.paths` |
| C | 向官方仓库提 PR 做成 built-in | 最正式，随版本分发 | 需接受 PR 审查，时间不可控，7.5 周内不现实 |

建议：**以 A 为主交付，同时保留 B 作为跨框架兼容层**，C 作为后续选项不纳入本期承诺。
→ 需确认：验收方期望的是哪种形态。若期望 built-in（C），则须现在就启动官方 PR 沟通。

**D10 · 是否要求 Skill 进入 `DevEcoRequiredSkills`**

官方有硬编码集合 `DevEcoRequiredSkills = {hmos-arkui-develop-skill, hmos-runtime-fix-skill}`（`skill.ts:16-19`）。进入该集合意味着：**`DEVECO_HOME` 未设置时，Skill 加载直接抛错**。

- **进入**：保证用户在环境不全时得到明确报错，而不是拿到一个跑不动的 Skill。**我们建议进入**，因为 Flutter 鸿蒙全链路强依赖 DevEco SDK（hvigor / ohpm / hdc 全在 `DEVECO_HOME` 下）。
- **不进入**：Skill 可加载，但脚本执行时才逐步失败。

→ 需确认：进入需改官方仓库的 `skill.ts`（属 C 路径），若只做 project 级 Skill 则**技术上无法进入该集合**，只能在 SKILL.md 里自查 `DEVECO_HOME` 并主动失败。建议采用后者。

**D11 · 官方 `build_project` 等 5 个工具对 Flutter 工程是否可用？**

README 列出的 `build_project` / `start_app` / `hdc_log` / `verify_ui` / `switch_cwd` 在本仓库源码中**未找到实现**（只命中测试文件），推测由 DevEco Studio 侧或运行时注入。这决定了我们是"直接调用官方构建工具"还是"自研 `build.mjs` 调 `flutter build hap`"——**两条路的实现工作量和稳定性差别很大**。

- 若可用且支持 Flutter 工程 → **优先复用**，我们只写错误解析层
- 若仅支持 ArkTS 工程 → 自研 `build.mjs`，但 `start_app` / `hdc_log` 仍可复用

→ 处理方式：**W1 第一件事就是装 `deveco` 实测**，不靠推测。这条不需要评审决策，但需要评审方知悉它会改变 M4 的实现形态。

**D12 · 判据的取用方式：自己核实重写，还是引用现成材料？ —— ✅ 已定：自己核实重写**

背景：本方案要用到四类判据——动作检索约束（8 条）、适配必要性维度（5 个）、ArkTS 三接口契约、环境检测覆盖面（九类）。这四类都能在外部材料里找到近似版本，但**没有一份是可以直接拿来跑的**：多数是给人看的流程指引，没有可执行脚本，也没有 `evals`。

**结论：四类判据一律自己核实后重写为自有实现，交付物不依赖任何外部材料。**

| 选项 | 做法 | 优点 | 代价 | 结论 |
|---|---|---|---|---|
| **A · 自己核实重写** | 8 条检索约束 → `triage_plugins.mjs` 断言 + 负向单测；5 个适配维度 → 判据表骨架；九类检测 → `doctor.mjs`；ArkTS 三接口 → 模板（以 har 源码为权威，官方模板作第二证据链） | 交付物自包含；外部失效无影响；外部缺陷不传导；语言统一 `.mjs`；责任边界清晰 | **多花 2–3 人日核实与重写** | ✅ **采纳** |
| B · 声明依赖 + 薄封装 | 在 `SKILL.md` 里声明前置依赖，运行时调用外部脚本与知识 | 初期成本低 | 验收方需另装依赖；对方改名/重构即断链；质量无担保 | ❌ 不采纳 |
| C · 复制进我们仓库 | 把外部材料直接复制进 `.deveco/skills/` 一起交付 | 交付物自包含 | 外部更新后我们的是过期版本，两处维护；缺陷原样带入 | ❌ 不采纳 |
| D · 只做编排层 | Skill 只负责"串流程 + 算指标"，不写领域能力 | 范围最小 | `api-index` + `names.zh.json` 无处存放，"语义映射"这个真空仍在，T2 生成器退化成模板填空 | ❌ 不采纳 |

**选 A 带来的三项执行要求（不是零成本，已计入 §八）**

1. **必须留溯源**：`references/criteria-sources.md` 逐条记录「判据内容 / 出处（哪份材料、哪行源码）/ 用什么独立方式核实过 / 核实日期 / 核实人」。这份文件的作用不是致谢，而是**让我们自己在半年后还能判断这条判据是否仍然成立**。
2. **每条判据必须配负向单测**：只写文字不写测试，等于把判据降级成注释。8 条检索约束逐条构造一个"本应被拒绝"的输入，测试必须红→绿可复现。
3. **交付物里不出现外部地址**：`SKILL.md`、`references/`、代码注释、README 一律不写外部仓库地址，不写"依赖某能力"。**进了交付物的东西，由我们负责。**

**这条决策带来的风险是 R11（判据本身可能是错的）**：判据错不会报错，只会安静地生成错误代码，比供应链断更难发现。缓解手段就是上面第 1、2 条——溯源 + 负向单测，两件都做不到，纪律就退化成"换了个地方的抄"。

---

## 十一、方案自评

**优势**

- 验收指标全部落到可量化、可复现、可被第三方重跑的口径上，而不是自说自话。
- T0~T3 四型分型把"生态优先"变成硬机制，避免陷入"每个插件都自己写桥接"的陷阱——这是本课题最容易走弯的路。
- 错误指纹库让成功率随项目数**单调上升**，机制上支持"零人工修复"的收敛。
- 明确拒绝把"编译通过"当成功，用 hilog 与探针拦截"真机不可用"，正对课题痛点。
- M0 环境探针与自动签名路径已在本机实测可行，不是纸面设计。
- **领域知识经过四源核实**：已实测发现至少 3 处流传较广的写法会直接导致编译失败（包名不存在、目录名过时、方法签名不符）。先核实再入库，等于把"Agent 会不会写出错的 ArkTS"这个风险从源头砍掉一大块。
- **摸清了工具链已自动化的边界**（签名、har 归集、ACL 收集），据此砍掉了原方案里三块重复实现的工作量，把 7.5 周里省下的时间投到 T2 生成器和基准集上。
- **环境安装链路已完全打通并留有实测矩阵**：SDK 双仓库、fvm 双路径、配置优先级四层、7 个已装版本的完整元数据、5 条环境类踩坑，全部有源码或实测依据。`doctor.mjs` 不需要"边做边猜"，而是照着已核实的判据实现。
- **端到端 release 构建已在本机跑通，不是纸面推演**：3.47.9 工程 `build hap --release --no-tree-shake-icons` **45.6s 成功，产出 24.4MB signed hap**；同时把中间遇的两个坑（`ohpm install failed` 假性失败、`Invalid SDK hash`）都做成了带实测依据的声明式指纹条目。这意味着 M4 的指纹库**开局就有两条 verified 记录**，而不是空表。
- **宿主规范已从"猜"变成"查"**：`git clone` 了 DevEco Code 源码，Skill 存放位置、frontmatter 字段、subagent schema、`evals` 格式、加载门槛全部有文件行号可查（附录 C）。**既然宿主确定，就该贴着宿主写**，而不是写个框架无关的四不像。
- **本地 API 索引是唯一可复现的 API 知识来源**：现有外部材料里的"Kit API 索引"多数只是索引壳、没有正文子目录，不能当作 API 知识源。所以 `api-index`（扫 SDK 4174 个 `.d.ts` 实生成）不是重复劳动，而是唯一可靠的那一份。
- **判据的取用方式是"可审计的溯源"，不是口头致谢**：`references/criteria-sources.md` 逐条记录「判据内容 / 出处 / **用什么独立方式核实过** / 核实日期」。结果是：**任何一条判据被质疑时，我们能当场指出证据链**。
- **四类判据各有独立证据链**：检索约束（8 条，每条都在本机复现过踩坑）→ `triage_plugins.mjs` 断言 + 负向单测；适配必要性维度（5 个）→ 判据表骨架；环境检测覆盖面（九类）→ `doctor.mjs`，并补上常规检查的盲区（那 5 项 ★ 判据）；ArkTS 三接口骨架 → 模板，以 **embedding har 源码为权威来源**，官方模板作第二证据链。**每一条都至少有两个独立来源指向同一结论才写进去。**
- **T2 桥接里最难的"原生 API → 鸿蒙 API 映射"有了可落地的解法，而不是一句"靠模型查文档"**：鸿蒙 SDK 自带 4174 个带完整元数据标注的 `.d.ts`，API 知识本身就在本地。方案把它做成"本地索引检索 + 中文语义桥 + 真机验证兜底"三段式，其中前两段离线可复现，第三段由 M5 兜底。**这是本方案相对"让模型去搜网页"这类做法的实质性差异**。

**薄弱环节（如实说明）**

- 功能完备度的分母（功能清单）由静态分析生成，边界情况（动态注册的路由、运行期拼装的通道名）会漏，可能造成分母偏小、指标偏乐观 → 用人工抽样复核 10% 清单来校准。
- T2 生成的桥接是"结构正确 + 语义按映射表推断"，映射表未覆盖的方法只能带 TODO 落地，靠设备探针判真伪 —— 这部分质量取决于能力映射表的覆盖广度。
- 7.5 周做出 10 个 10K 行项目的稳定 80%，是紧的。W4 的中间节点是硬门禁，不达标就降级范围。
- **API 20 SDK 缺失是当前最实的一个硬缺口**：本机只有 API 26，"支持 HarmonyOS 6.0.0+"这句话目前无法自证。这不是方案问题，是环境问题，但必须在 D5b 落地（见 §十）。
- **能力映射表是人工维护的**，它的覆盖广度直接决定 T2 能生成多少。目前只规划了存储/路径/设备/网络/媒体/权限 6 族，实际 10 个项目会遇到多少族还未知，需 W1 扫描后回填。
- **`Invalid SDK hash` 是一个必须由评审方共同承担的风险**：它不在我们的可控范围内（工具链缺陷），但会直接击穿"编译成功率"这一条。方案给出的解法是"验收命令带 `--no-tree-shake-icons`"，这需要 D8 的书面认可。**如果评审方不接受这个参数，这一条指标在当前 SDK 上就无法达成**——我宁可现在说清楚，也不想在 W7 交付时才发现分母是 0。
- **宿主 5 个内置工具是否适用于 Flutter 工程尚未实证**（D11）。这是方案里唯一一处"读代码读不出来、必须装了才知道"的地方。若它们对 Flutter 工程不可用，M4 要多写一层构建编排，7.5 周里约多占 2–3 天。**W1 第一件事就是实测这条**，不留到后面。
- **语义映射的准确率无法预先保证**。本地索引能保证"找到 API"，但保证不了"语义对"。闪光灯案例就是反证：数值对齐了，语义是错的。真实项目里这类坑有多少，要等 W3–W5 跑过 4 个 L2 项目才知道。**这是本方案最可能被低估的地方**，也是 R10 被单列的原因。缓解手段是 L2 强制标记 + M5 逐条裁决，但**完备度的上限受此制约**。
- **判据的核实成本是实打实的，且没有"上游修正我就跟上"的退路**。四类判据合计要多花 2–3 人日做核实与重写；若某条判据事后被证明不成立，只能靠我们自己发现（所以才有负向单测）。**这笔账的结论是：验收标准是"10 个项目、零人工修复"，这种强度下不能接受链路里有一处说不清依据的东西**（完整对比见 §八）。
- **风险已从"外部依赖"转成"判据准确性"，后者更难防**：外部依赖失效会报错，判据写错不会——它只会安静地生成错误代码。所以纪律必须落到两处硬约束上：**每条判据都要有 `criteria-sources.md` 里的核实记录**，**每条判据都要有负向单测**。这两条做不到，纪律就退化成"换了个地方的抄"。见 R11。

---

## 附录 A · 领域知识核实台账

把 `awesome-harmonyos-flutter`（57 篇 md）中的插件适配知识逐条对照**真实 SDK 源码**与**真机行为**后的核实结论。此表的作用是：**防止伪知识进入 `references/`**。凡未通过核实的内容，一律不进知识库。

### A.1 三处必须纠正的外部材料硬伤

均定位到具体文件与行号，可直接核查：

| # | 来源 | 原文 | 事实 | 影响 |
|---|---|---|---|---|
| 1 | `鸿蒙Flutter三方库适配指南/08.联合插件开发.md:95` | `import { MethodChannel } from '@hw/flutter-bridge';` | **该包不存在**。在解包后的 `flutter_embedding_debug.har`（`package/src/main/ets/` 全目录）中 grep `hw/flutter-bridge` **零命中**。正确为 `from '@ohos/flutter_ohos'` | 照抄即编译失败（找不到模块） |
| 2 | 同文件 `:85`、`:127` | 平台目录写作 `harmony/` | 已过时。当前工具链统一为 `ohos/`（`templates/plugin/ohos.tmpl`、`flutter create --platforms ohos`、`build har` 输出 `ohos/har/` 全部如此） | 照抄会建错目录，工具链无法识别 |
| 3 | 同文件 `:103`、`:106` | `setMethodCallHandler(this.handleMethodCall.bind(this))` + `handleMethodCall(method: string, args?: any): Promise<any>` | 真实签名为 `setMethodCallHandler(handler: MethodCallHandler \| null): void` 与 `onMethodCall(call: MethodCall, result: MethodResult): void`（同步返回，**不是 Promise**） | 照抄即类型不匹配，编译失败 |

### A.2 与源码一致、可放心入库的正确知识

| 知识点 | 文档出处 | 源码交叉验证 |
|---|---|---|
| 插件工程创建：`flutter create . --template=plugin --platforms=ohos --org xxx` | `三方库适配指南/07` | `templates/plugin/ohos.tmpl` 存在且结构一致 |
| pubspec 需声明 `ohos: package / pluginClass`（可选 `dartPluginClass` / `ffiPlugin` / `defaultPackage`） | `三方库适配指南/07` | `platform_plugins.dart:800-870` 的 `OhosPlugin.fromYaml`，`kConfigKey = 'ohos'` |
| 联合插件三种形态：整合式直接用（fluwx）；未整合式追加 `<pkg>_ohos` git 依赖（image_picker）；非联合插件用 `dependency_overrides` | `实战/18` | `ohos_plugins_manager.dart` 的 overrides 写入逻辑印证 |
| **`dependency_overrides` 陷阱**：无依赖冲突时不生效，需改用 `pubspec_overrides.yaml` | `实战/18` | 与 SDK 的 `addFlutterModuleAndPluginsSrcOverrides` 双路径设计一致 |
| `module.json5` 需加 `requestPermissions`，且 `reason` 引 `resources/base/element/string.json` | `三方库适配指南/07` | 官方 app 模板 `entry/src/main/module.json5.tmpl` 同构 |
| HAR 模式消费：`cp -r my_flutter_module/.ohos/har/* ohos_app/har/` | `实战/22-25` | `ohos_builder.dart` 的 `buildHar` 输出目录即 `ohosRootPath/har` |
| 源码模式（支持 hot reload）：`cp -r .ohos/flutter_module ohos_app/` → `rm -rf .ohos` → `ln -s ../ohos_app .ohos` | `实战/22-25` | 与 `addFlutterModuleAndPluginsSrcOverrides` 对应 |
| 混合开发页面跳转用 `FlutterEntry` + `FlutterView` + `FlutterPage({viewId})` | `实战/23-25` | `index.ets` 导出 106 项，含这三者与 `FlutterManager`、`FlutterEnginePreload` |
| `deviceTypes` 需含 `tablet` 才能平板全屏，且**改配置后必须卸载重装** | `实战/10` | 官方 `module.json5.tmpl` 默认即 `["default","tablet"]` |
| ohos-3.7 可用 X86 模拟器；ohos-3.22+ **必须 ARM Mac 模拟器** | `实战/12` | 与本次实机环境（arm64/API26）一致 |
| fvm 命名：文档要求 `custom_x.y.z`，实测 `nutpi/3.47.9-ohos-1.0.0` 亦可用 | `使用FVM安装Flutter.md` | 本机 `.fvmrc` 实测通过 → 该约束已放宽 |

### A.3 新发现的关键机制（外部材料未覆盖）

| 发现 | 位置 | 对方案的意义 |
|---|---|---|
| **工具链内置纯 Dart 自动签名**，含 AGC OAuth、token 加密复用、材料复用判定、三方一致性校验 | `signing/`（11 文件 4304 行）+ `ensureOhosSignedInfo` 四处调用 | R4 从"高风险"降为"低风险，只需满足账号前提"。**我们不自研签名**，只做前置条件校验 |
| **har 归集与 overrides 已全自动化** | `ohos_plugins_manager.dart`：`checkOhosPluginsDependencies` / `addPluginsModules` / `addFlutterModuleAndPluginsOverrides` | M2 从"实现归集"改为"校验归集"，省掉一整块工作量与出错面 |
| **ACL 权限自动收集**，按 SDK `PermissionDefinitions.json` 白名单过滤 | `signing/acl.dart`：`collectProjectAclPermissions` | 权限映射（M2-5）只需处理 `requestPermissions` 声明，ACL 部分交给 SDK |
| **构建流程顺序已固定**：`assembleHars` → `assembleHsps` → `removePluginsModules` → `addFlutterModuleAndPluginsOverrides` → `ohpmInstall` → 写引擎 hash | `ohos_builder.dart` | M4 的分阶段切分可直接对齐这条真实顺序，而不是自己发明 |
| **har 路径可绝对可相对**，由 `local.properties` 的 `useAbsolutePathOfHar` 控制 | `kUseAbsolutePathOfHar` + `SettingsFile` | 跨机器复现的隐性坑，必须进 `env-matrix` |
| **Impeller 开关落在 `buildinfo.json5`** 的 `enable_impeller`；混合合成另有 `enable_ohos_hybrid_composition` | `hvigor.dart:116` `setImpellerEnableFlag` | 真机渲染问题的第一处置点，进 `pitfall-catalog` |
| **`uitest dumpLayout` 可穿透 Flutter 自绘层** | 模拟器实测：51 节点，含 `Header("Flutter Demo Home Page")` / `Text` / `Button` | **M5 自动探针路线的可行性坐实**，这是整个"功能完备度可量化"的地基 |
| embedding `index.ets` 共导出 106 项 | `/tmp/harx/package/index.ets` | T2 生成器可用的 API 面已掌握，不必猜测 |

### A.4 知识核实方法（固化为流程，用于后续扩充）

```
线索（社区文档/issue）
   ↓
① 源码核对：解包 $FLUTTER/bin/cache/artifacts/engine/ohos-arm64/flutter_embedding_*.har
             （tar xzf，不是 unzip）→ 查真实 interface / 签名 / 导出
② 模板核对：$FLUTTER/packages/flutter_tools/templates/{app,plugin}/ohos.tmpl/
             → 官方认可的写法长什么样
③ 工具链核对：$FLUTTER/packages/flutter_tools/lib/src/ohos/*.dart
             → 该动作是否已被自动化、报错码是什么
④ 真机核对：模拟器/真机跑一遍 → 记录现象与判别命令
   ↓
四源一致 → 入 references/；不一致 → 以源码为准，并记入附录 A
```

> 本附录会在后续每轮扩充时继续追加。**原则：宁可 `references/` 少而准，不要多而伪。** 一份写错导入包名的"知识"，比没有知识更糟——因为它会被脚本与模型共同信任。

---

## 附录 B · 环境安装链路核实台账

本轮补入两处一手资料：① 官方 `oh-flutter/flutter_samples` 的 `docs/ohos/getting-started/` 环境搭建与 FVM 指导；② 本机 `~/projects/oh-flutter-guide/docs/` 的《鸿蒙Flutter框架 0day适配实战》系列（7 篇 + `sync-adaptation/` 子系列）。全部结论仍按 A.4 的四源方法核实。

### B.1 SDK 来源与版本命名（两套仓库，命名规则不同）

**这是 `doctor.mjs` 与 `env-matrix.md` 必须先分清的第一件事**，因为两条线的安装方式不一样：

| 仓库 | 地址 | 发布形态 | 适用版本线 |
|---|---|---|---|
| `CPF-Flutter/flutter_flutter` | `atomgit.com/CPF-Flutter/flutter_flutter` | **以分支**发布（`oh-3.32.0-release`、`oh-3.35.7-release`） | 3.35 及更早 |
| `oh-flutter/flutter_flutter` | `gitcode.com/oh-flutter/flutter_flutter.git` | **以 git tag** 发布（`3.47.5-ohos-1.0.0`） | 3.41+ / 3.47 |

命名规则：
- 分支名 `oh-<上游版本>-release`，**分支名 ≠ 实际版本号**（`oh-3.35.7-release` 装出来是 `3.35.8-ohos-1.0.4`，因为分支 HEAD 持续合入补丁）；
- tag 名 `<上游版本>-ohos-<补丁号>`，如 `3.47.9-ohos-1.0.0`，其中 `3.47.9` 对应上游、`1.0.0` 是 ohos 补丁迭代号。

> **判定权威**：任何"这个 SDK 到底是什么版本"的问题，一律读 `<sdk>/bin/cache/flutter.version.json`，不要信分支名、不要信目录名、不要信 `flutter --version` 的横幅（横幅里的 channel 字段是 `[user-branch]`，无信息量）。

### B.2 fvm 装 SDK：**tag 可以直装**

> **结论：tag 与分支都可以直接装。** fvm 4.0+ 的 fork 机制对 git tag 与分支一视同仁，不需要手动 clone。

#### 实测结论（fvm 4.3.1，本机）

```sh
$ fvm fork add nutpi https://atomgit.com/oh-flutter/flutter_flutter.git
$ fvm install nutpi/3.47.7-ohos-1.0.0        # 这是一个 git tag，不是分支
✓ Flutter SDK: SDK Version : nutpi/3.47.7-ohos-1.0.0 installed! (68.7s)
Setting up Flutter SDK: 3.47.7-ohos-1.0.0
OHOS: using customized Dart SDK ... from https://atomgit.com/oh-flutter/flutter_flutter/releases/download/3.47.7-ohos-1.0.0/dart-sdk-darwin-arm64-ohos.zip
```

`fvm api list` 的权威输出证实它是完整可用的 `release` 类型：

```json
{ "name": "3.47.7-ohos-1.0.0", "type": "release", "fork": "nutpi",
  "flutterSdkVersion": "3.47.7-ohos-1.0.0", "dartSdkVersion": "3.13.4", "isSetup": true }
```

`fvm fork` 功能自 **fvm 4.0.0** 引入（见其 CHANGELOG：`add: Manage Flutter SDKs from custom or forked repositories`），机制是让 `<别名>/<版本>` 指向任意 ref，**分支和 tag 都支持**。

#### 正确的心智模型

| 目标版本形态 | 首选路径 | 兜底路径 |
|---|---|---|
| **分支**（`oh-3.35.7-release`） | `fvm install <别名>/<分支名>` | — |
| **tag**（`3.47.9-ohos-1.0.0`） | **`fvm install <别名>/<tag>`（可以直装）** | 手动 `git clone --depth 1 --branch <tag>` 到 `~/fvm/versions/<别名>/` |
| 无网络 / 需打补丁后再初始化 | — | 手动 clone（因为要先改 `pubspec.yaml` 才能跑通，见 B.6 E2） |

**手动 clone 的真实价值不是"绕过 tag 限制"，而是"能先改文件再初始化"**——当某个 tag 的 `flutter_tools/pubspec.yaml` 指向已失效的仓库时（B.6 E2），`fvm install` 会因为初始化阶段失败而反复重试，此时手动 clone + 改 URL + `bin/flutter --version` 是唯一可行路径。

#### 一个易被误判的现象

本机 `fvm api list` 显示：

```
nutpi/3.47.7-ohos-1.0.0   type=release      ← tag 装的，正常
ohos/oh-3.35.7-release    type=unknownRef   ← 分支装的，反而不是 release
```

`type` 字段取决于 ref 类型，**与能否使用无关**。三个 `ohos/*` 分支版本的 `isSetup` 都是 `true`、都能正常编译。所以 `doctor.mjs` 判"SDK 可用"的正确依据是 `isSetup == true` + `flutter --version` 退出码 0，**不是** `type == "release"`。

#### 官方文档给的标准用法（分支场景）

```sh
fvm fork add flutter_ohos https://gitcode.com/CPF-Flutter/flutter_flutter.git
fvm install flutter_ohos/dev
fvm use flutter_ohos/dev        # 生成 .fvmrc + .fvm/flutter_sdk 软链
fvm flutter doctor -v
```

> **跨机器复现的坑（仍然成立）**：`.fvmrc` 里记录的是 `<别名>/<版本>`，别名是**本机注册的**。`nutpi` 这种自建别名在别人机器上不存在，`fvm install` 会失败。要做到"一条命令重跑"，`.fvmrc` 必须使用标准别名（`ohos` / `flutter_ohos`），或直接以 `flutter.version.json` 的 `frameworkVersion` 作为唯一权威标识。

### B.3 环境变量与配置优先级

配置优先级有四层，其中 `flutter config --ohos-sdk` **优先级最高**，也是最容易被忽略的一层：

```
① flutter config --ohos-sdk <path>     ← 最高，写进 ~/.flutter_settings
② OHOS_HOME
③ OHOS_SDK_HOME
④ PATH 中的 hdc 反推（<sdk>/<api>/toolchains/hdc 往上三层）
```

源码依据：`ohos_sdk.dart:129-149`（`localOhosSdk()` 的 `if / else if` 链）+ `commands/config.dart:64/186`（`--ohos-sdk` 选项真实存在）。

另一个 `DEVECO_SDK_HOME` 容易搞错的点：官方文档写的是 `DEVECO_SDK_HOME=$TOOL_HOME/sdk`（即 `/Applications/DevEco-Studio.app/Contents/sdk`，**不是** `.../sdk/default`）。后者是更内一层，填错会触发 `No Hmos SDK found`。

官方推荐的环境变量全量（macOS/Linux，`~/.zshrc`）：
```sh
export JAVA_HOME=<JDK17+ path>
export PATH=$JAVA_HOME/bin:$PATH
export TOOL_HOME=/Applications/DevEco-Studio.app/Contents
export DEVECO_SDK_HOME=$TOOL_HOME/sdk
export PATH=$TOOL_HOME/tools/ohpm/bin:$PATH
export PATH=$TOOL_HOME/tools/hvigor/bin:$PATH
export PATH=$TOOL_HOME/tools/node/bin:$PATH
export HDC_HOME=$TOOL_HOME/sdk/default/openharmony/toolchains
export PUB_CACHE=~/Pub/Cache
export PATH=<flutter_flutter path>/bin:$PATH
export PUB_HOSTED_URL=https://pub.flutter-io.cn
export FLUTTER_STORAGE_BASE_URL=https://storage.flutter-io.cn
export FLUTTER_GIT_URL=https://atomgit.com/CPF-Flutter/flutter_flutter.git
```

### B.4 官方环境文档里的两条关键限制

| 限制 | 内容 | 对方案的影响 |
|---|---|---|
| JDK | **17 及以上**（不是恰好 17） | 判据必须是 `>=17` 而不是 `==17`。本机 JBR 25 满足下限 |
| 模拟器 | 仅支持 **macOS(arm64)** 与 **Windows(x64)**，**不支持 macOS(x86)** | 与实战系列"ohos-3.22+ 必须 ARM Mac 模拟器"一致，两条独立来源互证，可放心写进 `env-matrix` |

### B.5 本机已装 SDK 的真实版本矩阵（实测，可直接入库）

读取 7 个 SDK 的 `bin/cache/flutter.version.json` 得到，比任何文档都准：

| 目录 | frameworkVersion | repositoryUrl | Dart | DevTools |
|---|---|---|---|---|
| `ohos/oh-3.32.0-release` | `3.32.4-ohos-0.0.1` | CPF-Flutter（atomgit） | 3.8.1 | 2.45.1 |
| `ohos/oh-3.35.7-release` | `3.35.8-ohos-1.0.4` | CPF-Flutter（atomgit） | 3.9.2 | 2.48.0 |
| `ohos/oh-3.47.5-release` | `3.47.5-ohos-1.0.0` | oh-flutter（gitcode） | 3.13.4 | 2.60.0 |
| `nutpi/3.47.7-ohos-1.0.1` | `3.47.7-ohos-1.0.1` | oh-flutter（atomgit） | 3.13.4 | 2.60.0 |
| `nutpi/3.47.8-ohos-1.0.0` | `3.47.8-ohos-1.0.0` | oh-flutter（atomgit） | 3.13.4 | 2.60.0 |
| `nutpi/3.47.9-ohos-1.0.0` | `3.47.9-ohos-1.0.0` | oh-flutter（atomgit） | 3.13.4 | 2.60.0 |
| `nutpi/3.47.9-ohos-dev` | `3.47.9-ohos-dev` | **`git@atomgit.com:...`（SSH）** | 3.13.4 | 2.60.0 |

三条可直接用的推论：
1. **上游 ↔ 分叉换算看 `dartSdkVersion`**：3.32→Dart 3.8、3.35→3.9、3.47→3.13。这是判断"某个 SDK 是否满足第三方包 `sdk: '>=X.Y.Z'` 约束"的最快方式。
2. **`nutpi/3.47.9-ohos-dev` 的 repositoryUrl 是 SSH 地址**——这正是实战系列 P6 记录的坑（见 B.6），说明该问题在 dev 通道仍会复现，`doctor.mjs` 需要检查这一项。
3. **同一大版本下补丁号递增**（3.47.5 → 3.47.7 → 3.47.8 → 3.47.9），选择时按 `CHANGELOG_OHOS.md` 里需要的修复项定，不是越新越好（新版本可能引入新问题，需 W1 实测各版本基线）。

### B.6 六条经核实的环境类踩坑（补入 `pitfall-catalog`）

| # | 现象 | 根因 | 处理 | 核实状态 |
|---|---|---|---|---|
| E1 | 误以为 `fvm install <别名>/<tag>` 装不上 | "fvm fork 只认分支名"这个说法不成立 | **tag 可以直装**。真实会失败的是 E2 那种"仓库已迁移"的情况 | **本机实测**：`fvm install nutpi/3.47.7-ohos-1.0.0` 成功 |
| E2 | `fvm install` 反复输出 `Resolving dependencies...` / `Unable to 'pub upgrade' flutter tool. Retrying... (N tries left)`，最终失败 | `flutter_tools/pubspec.yaml` 的 `dependency_overrides` 指向 **`hxa-flutter` 组织**，该组织已失效（HTTP 404），git fetch 返回 `403 <CH.00905403> project could not be found` | 把 URL 中的 `hxa-flutter` 换成 **`oh-flutter`**（同一仓库同名 `flutter_3.47.4_deps` 分支仍存在），再重跑初始化 | **本机实测**：`curl` 对比 `hxa-flutter`→404 / `oh-flutter`→200；打补丁后 `3.47.7-ohos-1.0.0` 成功 `flutter --version` |
| E2b | 同上失败在 `fvm install` 里**无法中途截断**（fvm 自带重试 9 次，每次 5 秒，且初始化失败会让整个 install 判失败） | 初始化在 `fvm install` 内部执行，没有"先装后修"的钩子 | 遇到这类版本，改用**手动 clone → 改 pubspec → `bin/flutter --version` → fvm 自动识别缓存** 的路径（B.2 表第三行） | 本机实测 |
| E3 | `No Hmos SDK found. Try setting the HOS_SDK_HOME` | SDK 路径未配或填深了一层 | `flutter config --ohos-sdk /Applications/DevEco-Studio.app/Contents/sdk`，用 `flutter config --list` 验证 | 官方文档 + 源码 `ohos_sdk.dart:132` 双证 |
| E4 | `pub get` 建议装"Flutter 3.47.6"但装不了 | 提示的是**上游官方**版本号 | 换成满足约束的 ohos 分叉版本（看 `dartSdkVersion` 对照），不要去找上游包 | 实战系列 P8，机制与 pub 解析一致 |
| E5 | 找不到 signature 相关逻辑 / 产物名对不上 | 产物路径与命名随 flavor 变化 | 读 `project.dart:1377` 的 `getSignedHapFile(flavor)` → `getSignedFile(..., shouldCodesign: true)`；macOS 为 `entry/build/{flavor}/outputs/{flavor}/entry-{flavor}-signed.hap`，Windows 为 `entry/build/default/outputs/{flavor}/entry-{flavor}-signed.hap` | **本机实测源码**，路径注释就在函数上方 |

### B.7 资料可用性评级

| 资料 | 评级 | 说明 |
|---|---|---|
| 官方 `docs/ohos/getting-started/`（env-setup / fvm-introduction / project-structure / architecture） | **A · 可直接入库** | 与源码逐条对得上；但偏"标准路径"，未覆盖 tag 版本与各类报错细节 |
| **`~/Downloads/articles/oh-flutter-guide/`（成品 10 篇，2026-10-28）** | **A+ · 首选入库源** | 见 B.8。比 `~/projects/` 下的草稿（10-13）更新更完整，且 `SERIES_PLAN.md:107` **已自行勘误 fvm 说法**，是我们判定"该系列可信"的重要信号——愿意公开纠错的资料，其未勘误部分也更值得信任 |
| `~/projects/oh-flutter-guide/docs/01~07`（0day 系列消费侧草稿） | **A · 可直接入库** | 全部标注了真实环境与复现条件，且**记录的是失败与绕行**，正是 `pitfall-catalog` 需要的形态。**但已被成品系列取代，入库时以成品为准** |
| `~/projects/oh-flutter-guide/docs/sync-adaptation/`（生产侧 11 篇） | **B · 参考，选择性入库** | 讲的是自建 fork、同步上游、自编引擎。与本课题"消费已发布 SDK"不同层，仅在需要理解引擎/产物来源时引用 |
| `awesome-harmonyos-flutter`（57 篇） | **C · 仅作线索** | 见附录 A.1，至少 3 处会导致编译失败，代码级结论不可采信 |

### B.8 成品 10 篇系列的知识台账

资料位置：`~/Downloads/articles/oh-flutter-guide/`，10 篇全部成稿 + `SERIES_PLAN.md`。**这是目前找到的最权威的消费侧实操记录**，且与本课题（消费已发布 SDK、不做底座）完全同层。

**① CP1–CP14 消费侧坑编号体系 —— 必须与我们自有编号隔离**

该系列用 `CP<n>` 编号消费侧坑，与我们的三套编号**不能混用**：

| 编号体系 | 归属 | 含义 |
|---|---|---|
| `P1–P29` | 本方案生产侧 | 引擎构建、framework 同步、发布流水线 |
| `E1–E7` | 本方案环境侧 | 见 B.6 |
| `C0–C10` | **SDK 源码**（`signing/regenerate.dart`） | 签名材料复用判定链，这是 SDK 自己的常量，不可改名 |
| `CP1–CP14` | **成品系列** | 消费侧踩坑，引用时保留 `CP` 前缀 |

`references/` 里的编号必须带体系前缀（如 `CP5`、`E2`、`C3`），禁止裸写数字——四套编号跨段复用会造成"同一个数字指两件事"的混乱。

其中与本课题直接相关的几条：

| CP | 内容 | 对本方案的影响 |
|---|---|---|
| **CP5** | **裸 tag 名 `fvm install 3.47.8-ohos-1.0.0` 会挂**——不带 fork 别名时 fvm 去默认仓库 `github.com/flutter/flutter` 找引用，ohos 的 tag 当然不在那里 | `doctor.mjs` 必须校验 `.fvmrc` / 安装命令**带别名**。**本机实测复现**：裸 tag 名挂起 1m22s 无返回 |
| **CP6** | 依赖 URL 用 SSH 形式（`git@atomgit.com:...`）在无密钥环境失败 | 基准集内所有 SDK 的 `repositoryUrl` 必须是 HTTPS。本机 `nutpi/3.47.9-ohos-dev` 当前是 SSH，需在 W1 修正 |
| **CP9** | **分支名 ≠ 版本号**（`oh-3.47.8-release` 分支里的实际版本是 `3.47.8-ohos-1.0.0`） | 任何"按版本号推断分支/标签"的逻辑都必须禁止；只能读 `flutter.version.json` |
| **CP11** | `.fvm/` 软链接被误提交入库 | 基准集仓库的 `.gitignore` 必须含 `.fvm/`；`scan_project.mjs` 检查此项 |
| **CP12** | 用**上游** `engine.version` 去对比 ohos 分叉的引擎，必然不一致 | 版本闭环比对必须用 ohos 侧的同源产物，见 B.8 ③ |

**② `SERIES_PLAN.md:107` 关于 fvm 的结论（与我们的实测互证）**

> 「fvm 口径：fvm 4.x 的 fork 别名**可以直装 tag 版本**（本机 4.3.1 实测），全系列统一写成 `fvm install <别名>/<tag>`；"fvm 装不了 tag"是**已勘误的旧说法**，只允许以"纠偏"语境出现。真正的坑是**不带别名时 fvm 去默认仓库（官方 flutter/flutter）找引用**（CP5）。」

这条与本机的实测是**同一结论、两条独立路径**（本机实测 vs 材料自勘误），可以放心写进 `env-matrix`。

同文件第 21 行还有 fvm 装 tag 的实测数据（2026-10-28），可用于 `doctor.mjs` 的耗时预估与磁盘检查：

| 方式 | 耗时 | 落地体积 | 其中 `.git` |
|---|---|---|---|
| `fvm install <别名>/3.47.8-ohos-1.0.0` | clone 76.8s，端到端 **1 分 49s** | **3.1 GB** | 2.0 GB |
| 手动浅克隆 `--depth 1` | — | 1.4 GB | 141 MB |

→ 这条有实际价值：**基准集的 10 个项目如果各自带一个 `fvm` 版本，磁盘会爆**。方案应对：所有项目共享同一份 SDK，`.fvmrc` 指向同一个别名/版本，不各自安装。

**③ 四道质量闸 + 七件套版本闭环（来自成品 `10-verification-acceptance.md`）**

这与本方案 §一 的口径互补：我们定"怎么算通过"，它定"通过前要过哪几道闸"。

| 闸 | 判据 |
|---|---|
| 编译闸 | ninja **0 FAILED** + `flutter analyze` **0 error** |
| 单测闸 | 真机 **1723 全绿**（模拟器基线 1703/1726，20 项失败为环境性） |
| 构建闸 | 三档 `build hap` 冒烟（debug / profile / release） |
| 发布闸 | 字体端口在位 + 11 附件与覆盖键核对 |

**七件套版本闭环**：`framework → engine → Dart → patched_sdk → gen_snapshot → libflutter.so → libapp.so`，**必须同源同构建模式**。任一项错配都会表现为运行期崩溃而非编译失败——这正是本方案 M5 要拦的东西。

**④ 六个"症状与根因距离极远"的拦路虎（成品 10 §2.2，全部要进指纹库）**

| # | 症状 | 根因 | 我们的处理 |
|---|---|---|---|
| 1–3 | （环境类，已并入 B.6） | — | — |
| **4** | `Could not resolve "../plugins/GeneratedPluginRegistrant"` | `project.dart` 的 `ensureReadyForPlatformSpecificTooling` 里 `anyPlatformEnabled` 枚举**不含 `ohosPlatform`**，导致 `_writeOhosPluginRegistrant` 从不触发 | **这是 SDK 缺陷**，修复算子是"手动生成 Registrant"而非改项目代码；必须写成声明式算子 |
| **5** | `18 cannot be lower than 24` / `00303083` | `compatibleSdkVersion` 猜值。必须读 `sdk-pkg.json` | 新增 `read_sdk_version` 算子（见 §M4） |
| **6** | `[ERROR] ohos build not configured to sign` | `build hap` 的 `--codesign` **默认 true**，`checkOhosSignedInfo`（`hvigor.dart:368`）只校验 `app.signingConfigs` 非空 | 验证阶段统一用 `--no-codesign`；正式产出才走签名 |

> **#6 的细节值得单独记**：`checkOhosSignedInfo` 的判据只是"`signingConfigs` 非空"，**并不校验材料是否有效**。所以"配了签名但材料是坏的"能过这一关，然后死在更后面——这种"校验点太浅"的设计是最难排查的一类。

**⑤ 双 Dart SDK 兼容陷阱（成品 04 §10.1）**

> oh-flutter 的自定义 Dart SDK 把 `String.allMatches` 的**参数类型从 `Pattern` 改成了 `String`**。

影响：任何在 `flutter_tools` 层或脚本层写 `str.allMatches(patternObject)` 的代码，在 oh-flutter 下**编译不过**。这是 `patched_sdk` 与上游的**不兼容改动**，不是我们用错。对策：M4 的修复算子若涉及改动 Dart 代码，需同时校验这一点；`references/` 里要明确标注"oh-flutter 的 Dart SDK 有源级不兼容修改"。

**⑥ 自动签名的六阶段主流程（成品 04 §2.2，用于 `doctor.mjs` 的检查点设计）**

| 阶段 | 内容 | `doctor.mjs` 对应检查 |
|---|---|---|
| ① 入口检查 | `build-profile.json5` 已有 `signingConfigs` → **静默返回，不做任何事** | 判断"是否需要签"而非"是否签好" |
| ② 登录态 | 读加密 token → `jwToken/check` | `~/.ohos/config` 是否存在及权限 |
| ③ C0–C10 短路 | 材料复用判定链 | 不重复探测，交给 SDK |
| ④ 本地材料 | `hap-sign-tool.jar generate-keypair` / `generate-csr` | 校验 `java` 真实可用（**macOS `/usr/bin/java` 是 stub**） |
| ⑤ 云端交换 | 证书上传下载（带 sha256 校验） | 需网络 + AGC 账号 |
| ⑥ 写配置 | 写回 `build-profile.json5` | — |

实测复用效果（同文档 §7.2）：

```
$ flutter build hap --verbose
[        ] Auto-signing: reusing existing material (C0-C10 all passed).
[ +917 ms] start hap build...
```

→ **第二次构建零云端调用**。这条对 10 项目 × 多轮迭代的验收流程意义重大：只要材料有效，签名不会成为每轮构建的耗时项。

**⑦ JDK 解析顺序（成品 04 §10.1，修正我们 B.3 的说法）**

macOS 的 `/usr/bin/java` 是一个 **stub**：它**能通过 `canRun` 检测，但没有 JVM**。所以只判断"命令存在"是不够的。

正确解析顺序：**`JAVA_HOME` → DevEco JBR → `PATH`**。

另两条同源约束：
- `DEVECO_SDK_HOME` 必须指向 `.../Contents/sdk`（**不能是 `Contents/`**）。
- `hvigor` 与 `node` 在 `Contents/tools/` 下，**不在系统 `PATH`**——脚本调用必须用绝对路径。

---

## 附录 C · DevEco Code 宿主规范核实台账

**核实方式**：`git clone --depth 1 https://atomgit.com/openharmony-sig/deveco-code.git` 后直接读源码，不依赖网页文档。以下每条都给出文件与行号，可逐条复核。

### C.1 Skill 存放位置与扫描路径（`docs/skill-authoring.md`）

**三种合法位置**：

| 类型 | 源位置 | 运行时位置 |
|---|---|---|
| Built-in | `packages/opencode/resources/skills/<name>/SKILL.md` | `~/.local/share/deveco/skills/<name>/`（启动时从二进制释放） |
| User (global) | `~/.config/deveco/skills/<name>/SKILL.md` | 同左 |
| User (project) | `<repo>/.deveco/skills/<name>/SKILL.md` | 同左 |

**运行时实际扫描的全部路径**：

| 位置 | 作用域 | 默认 |
|---|---|---|
| 内置数据目录 | builtin | 开 |
| `<repo>/.deveco/{skill,skills}/`（向上walk到 worktree） | project | 开 |
| `~/.config/deveco/skills/`、`~/.deveco/skills/` | global | 开 |
| `<repo>/.agents/skills/`、`~/.agents/skills/`（向上walk） | project / global | 开 |
| `<repo>/.claude/skills/`、`~/.claude/skills/`（向上walk） | project / global | **关**（`DEVECO_DISABLE_CLAUDE_CODE_SKILLS` 默认 `true`） |
| 配置里的 `skills.paths` / `skills.urls` | 逐条 | 配置后开 |

**三条"看着对其实错"的坑（原文明确警告）**：

1. **`.opencode/skills/` 在本 fork 中不被扫描**——"it is an upstream leftover, and a skill placed there never loads"。这是最容易踩的一个，因为该目录在官方仓库里真实存在（还放着 `effect/SKILL.md`）。
2. **`~/.local/share/deveco/skills/` 是运行时产物，不是工作区**——"wiped and re-extracted on every version change"。手写进去的内容会在下次版本变更时消失。
3. **`.agents/` 与 `.claude/` 是给其他工具的互操作路径，不是本项目的约定**——"A skill the project maintains belongs in `resources/skills/`, not in either of them."

> **修订（2026-11-13）**：主交付位置已改为 `.agents/skills/flutter-ohos-expert/`。理由变更——以 Codex 与 Claude Code 的 Agent Skills 开放规范为权威，`.agents/skills/` 是 Codex 原生位置且 DevEco Code 加载器也扫描它，故作为规范落点；Claude Code 用户复制到 `.claude/skills/` 即可。`.deveco/skills/` 仍是 DevEco Code 的合法 project 级路径（见上方运行时扫描路径表），保留作兼容。原"`.deveco` 是唯一正统位置"的结论已作废。

### C.2 `SKILL.md` frontmatter 规范

| 字段 | 必填 | 约束 |
|---|---|---|
| `name` | **是** | 小写、连字符分隔、≤64 字符，**约定与目录名一致** |
| `description` | **实质必填** | 无 description 的 Skill 会被**静默过滤，永远到不了模型** |
| `license` / `compatibility` / `metadata` | 否 | — |

**`name` 与目录名必须一致的真实原因**（原文）：IDE 把 **user skill 的 slash-command 列表按目录名建索引**，再与后端返回的 **frontmatter name** 做 join；两者不一致会导致 **Skill 从 IDE 的 `/` 弹窗消失，且启用/禁用开关失效**。CLI 本身不校验这一点，所以这是个"CLI 能用、IDE 坏掉"的隐蔽故障。

**绝对不能做的事**：
- **不要加 `.version` 文件**。提取器写这个标记，它的存在是"目录归程序所有"的唯一标志。加在 user skill 里 → 下次升级被删除；从 built-in 里删掉 → 永久冻结在旧内容。
- built-in 判定**靠标记文件，不靠名字**，不要改成基于名字的判断。

`skill.ts` 加载时的额外机制：
- `FILES.md` 白名单（`FILES_WHITELIST = "FILES.md"`，`skill.ts:10`）：若 Skill 目录下有 `FILES.md`，其内容会被解析成"建议读取的文件清单"，以 `@note` 开头的行作为注解。**这是给大 Skill 做目录索引的官方机制，我们应该用**。
- `DevEcoRequiredSkills`（`skill.ts:16-19`）：集合内 Skill 在 `DEVECO_HOME` 未设时**加载直接抛错**：`"DEVECO_HOME environment variable is not configured. PLEASE set your DEVECO_HOME path manually and restart."`

### C.3 子智能体定义（`packages/core/src/v1/config/agent.ts`）

字段清单（已在前文 §六 展开）：`model` / `variant` / `temperature` / `top_p` / `prompt` / `disable` / `description` / `mode` / `hidden` / `options` / `color` / `steps` / `maxSteps`(废弃) / `permission` / `tools`(废弃)。

关键点：
- `mode` 三值：`subagent` / `primary` / `all`。我们全部用 `subagent`。
- `hidden: true` 把 subagent 从 `@` 补全菜单隐藏（**仅 `mode: subagent` 有效**）。
- `steps` 取代 `maxSteps`：**这是给循环型 subagent 的硬护栏**，`build-fixer` 必须设。
- `tools` 已被 `permission` 取代，但**兼容处理**：`tools: {write: false}` 会被 normalize 成 `permission.edit = "deny"`。
- 官方自带示例：`.opencode/agent/triage.md`（`mode: primary` + `hidden: true` + `tools: {"*": false, "github-triage": true}`），可作为格式参照。

### C.4 `evals/evals.json` —— 官方事实标准

官方 6 个内置 Skill 中，`hmos-runtime-fix-skill`、`hmos-dfx-analyzer`、`hmos-design-to-arkts` 三个都带 `evals/evals.json`。格式极简：

```json
{
  "skill_name": "hmos-runtime-fix-skill",
  "evals": [
    {
      "id": 1,
      "prompt": "点击应用就闪退，没有日志",
      "expected_output": "加载 hmos-runtime-fix-skill；优先从用户现有证据中建立 crash anchor；若缺少可用日志，使用 devecocli device list 选择设备……",
      "files": []
    }
  ]
}
```

**为什么这对我们重要**：这是"Skill 质量可被机器校验"的官方形态。对我们的意义有三层：

1. **可以直接拿来验收**。我们的 `evals.json` 每条用例就是一个真实迁移场景（如"这个 Flutter 工程跑 `flutter build hap` 报 XXX，帮我修"），`expected_output` 写清"应当先做什么、不该做什么"。验收方跑一遍就知道 Skill 会不会误触发、会不会瞎改代码。
2. **反向约束 SKILL.md 的写法**。写 eval 时会逼出"这个 Skill 到底该在什么条件下被加载"——这正是 `description` 最容易写糊的地方（官方 `hmos-arkui-develop-skill` 的 description 里连 "Triggers — .ets, ArkTS, ArkUI…" 都列出来了，就是被 eval 逼出来的）。
3. **防止负迁移**。`expected_output` 能明确写"**不应**大范围 Read/Glob 工程"这类反面约束（官方 eval #1 正是这么写的）。

我们的 eval 用例规划（初版 10 条，覆盖四型与主链路）：

| # | 场景 | 期望行为要点 |
|---|---|---|
| 1 | 纯 Dart 工程，要求迁鸿蒙 | 走 T1 判定，不生成任何原生代码 |
| 2 | 含 `shared_preferences`，已适配 | 判定 T0 未整合式，追加 `_ohos` 依赖 |
| 3 | 含自研插件（有 Kotlin 实现、无 ohos） | 判定 T2，生成 ArkTS 桥接，通道名逐字符一致 |
| 4 | 含依赖 Android `.so` 的插件 | 判定 T3，生成可诊断空实现，**不抛 MissingPluginException** |
| 5 | `flutter build hap` 报 `Invalid SDK hash` | **直接加 `--no-tree-shake-icons` 重试**，不改业务代码 |
| 6 | `ohpm install failed` / 00306053 | 先重跑 ohpm，再谈诊断，**不先怀疑网络** |
| 7 | `compatibleSdkVersion` 报 `18 cannot be lower than 24` | 读 `sdk-pkg.json`，**不靠试错** |
| 8 | 编译通过但真机 `MissingPluginException` | 走 device-verifier，定位到具体通道，归因到桥接而非编译 |
| 9 | 要求"帮我写个 ArkTS 页面" | **不加载本 Skill**（那是 `hmos-arkui-develop-skill` 的职责） |
| 10 | `DEVECO_HOME` 未设 | 明确报错并给出设置指引，**不静默降级** |

> 第 9 条是"负向用例"，用来验证我们不越界抢官方 Skill 的活。这类用例在 Skill 评测里比正向用例更能暴露问题。

### C.5 官方内置 Skill 普查（确认 Flutter 零覆盖）

`packages/opencode/resources/skills/` 下 6 个：

| Skill | 职责 | 带 evals | 带 scripts |
|---|---|---|---|
| `hmos-arkui-develop-skill` | ArkTS/ArkUI 编码约束 + API 速查（`references/quick-apis/` + `quick-rules/`） | 否 | 否（纯知识） |
| `hmos-runtime-fix-skill` | jscrash / 运行时崩溃诊断 | **是** | **是**（`.mjs` 多个） |
| `hmos-dfx-analyzer` | DFX 日志分析（cppcrash 等） | **是** | 否 |
| `hmos-design-to-arkts` | 设计稿（Figma/Pixso/MasterGo）→ ArkTS | **是** | 是（含 `validate_references.py`） |
| `deveco-cli` | deveco CLI 用法 | 否 | 否 |
| `ui-verification-with-deeplink` | 深链式 UI 验证 | 否 | 否 |
| `customize-deveco` | 自定义 DevEco Code 的示例 Skill | 否 | 否 |

**全仓 `flutter` 关键词命中仅 2 处**，均非能力覆盖：

```
packages/ui/src/components/file-icons/types.ts:756  "FolderFlutter"        ← 文件图标名
packages/opencode/resources/skills/hmos-design-to-arkts/.../design-spec.md:81
  "若SDK需支持Flutter/React Native等跨平台环境，需设计桥接层架构"   ← 一句设计规范
```

**结论：课题描述里"官方鸿蒙智能体主攻 ArkTS/ArkUI 原生，不覆盖 Flutter 鸿蒙版这套独立工具链"这一判断，经源码级核实完全成立。** 这不是推测，是可复核的事实。

### C.6 官方工具面与我们脚本的分工

官方在 README 中列出的鸿蒙能力工具：`build_project`、`start_app`、`hdc_log`、`verify_ui`、`switch_cwd`。

> **注意一处待核实项**：这 5 个工具的实现在本仓库源码中**未找到直接定义**（`grep build_project` 只命中测试文件 `analytics-plugin.test.ts`）。README 说明它们是 HarmonyOS 场景集成能力，推测由 DevEco Studio 侧或运行时注入提供。**这一点需要在 W1 实际安装 `deveco` 后验证**——验证方法：在会话中查看可用工具列表，或读 `packages/opencode/src/tool/registry.ts` 的注册来源。
>
> 这个待核实项影响我们的架构决策：**如果 `build_project` 实际可用，我们就直接调用它，不自研构建编排**；如果不可用或不适用 Flutter 工程（它是为 ArkTS 工程设计的），我们才自己写 `build.mjs` 调 `flutter build hap`。这是一个**必须尽早确认的分叉点**，已列入 W1 任务与决策点 D11。

**分工原则**：官方工具优先，我们只补它不覆盖的部分。

| 环节 | 用谁 | 说明 |
|---|---|---|
| 构建 ArkTS/hap | 官方 `build_project`（待核实）或我们 `build.mjs` | 取决于 C.6 待核实项 |
| 装机运行 | 官方 `start_app` | 不自研 `hdc install` 封装 |
| 日志采集 | 官方 `hdc_log` | 我们的 `parse_errors.mjs` 只做归一化，不负责采集 |
| UI 验证 | 官方 `verify_ui` | 我们的 `device-verifier` 复用它，只在需要 `uitest dumpLayout` 原始控件树时下沉 |
| 切换工程目录 | 官方 `switch_cwd` | 多项目批量评测时用 |
| Flutter 侧一切 | **我们** | SDK 探针、插件分型、桥接生成、错误指纹 |
