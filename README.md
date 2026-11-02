# Flutter 鸿蒙版开发专家智能体

把「Flutter 工程迁到 HarmonyOS」收敛成一条**有闸门、可归因、可复现**的四阶段流水线。

面向 DevEco Code，作为一个 project 级 Skill 交付：`clone` 下来即可用。

---

## 为什么需要它

官方鸿蒙智能体（DevEco Code）主攻 ArkTS / ArkUI 原生开发，对 **Flutter 鸿蒙版这套独立工具链**覆盖为零。这不是推测——把官方内置的 7 个 Skill 全量普查一遍，`flutter` 关键词命中只有 2 处：一个文件图标名（`FolderFlutter`），一句设计规范（"若 SDK 需支持 Flutter/React Native 等跨平台环境，需设计桥接层架构"）。**零能力覆盖。**

而 Flutter 迁鸿蒙的真实痛点，官方能力一个也接不住：

| 痛点 | 现状 | 本项目的回答 |
|---|---|---|
| 海量插件直接 `MissingPluginException` | 运行时才炸，无归因 | T3 生成**可诊断空实现**（抛带能力名的 `UnimplementedError`），进缺口清单 |
| 编译通过、真机不可用 | 最难发现的一类 | 语义映射表 + `// TODO(bridge)` 代码内标记 + 真机逐条裁决 |
| 环境问题爆发点离根因太远 | 报错信息指错方向 | 九类探针 + 5 项 ★ 判据，每项带 `evidence` 原始证据 |
| 全靠人工查 API 文档 | 慢、不可复现、会滞后 | 本地 API 索引（4174 个 `.d.ts` 的元数据全可机器提取） |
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
判定 B 生态已适配？ ── 有 ──► T0 换源（零代码生成）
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

---

## 三个技术难点的解法

**① Android/iOS 原生 API → 鸿蒙 API 的语义映射**

不靠模型记忆，也不靠联网查文档，而是**把 SDK 本身变成可检索的知识库**：

| 事实 | 数据 |
|---|---|
| `.d.ts` 类型声明文件 | 4174 个 |
| `js/api/` 顶层 API 模块 | 470 个 |
| `@syscap` 能力域标注 | 31070 处 |
| `@permission` 权限标注 | 2136 处 |
| `@since` 版本标注 | 31620 处 |
| `@throws` 错误码说明 | 23350 处 |

检索是三步收敛而非全库 grep：能力域定位 → 模块内查符号 → 签名核对。唯一无法自动化的是**中文语义桥**（用户说"闪光灯"，SDK 里叫 `FlashMode`）——这张表人工维护，初版 120–200 条，约 2 人日，这是如实说明的固定成本。

**② "编译通过、真机不可用"怎么拦**

三层拦截，缺一不可：

- **语义映射表**拦语义差异。标准样本：Android `TORCH_MODE_ON` 是"手电筒常亮"，对应鸿蒙 `FLASH_MODE_ALWAYS_OPEN = 3`，**不是** `FLASH_MODE_OPEN = 1`。数值碰巧相同，语义完全不同——按数值对齐会得到"拍照时闪一下"而不是"一直亮"。
- **代码内 `// TODO(bridge)` 标记**拦遗忘。L2 近似映射必须在生成位置打标，报告没人读，代码才有人读。
- **真机探针**拦判断失误。`uitest dumpLayout` 能穿透 Flutter 自绘层拿语义控件树（实测取到 51 个节点），配合 `hilog` 模式拦截，让"UI 看着正常但通道已炸"也能被判失败。

**③ 构建报错怎么收敛**

错误指纹化：`sha1(stage | error_code | normalized_message | file_pattern)`，归一化去掉绝对路径、行号、随机 hash、时间戳。命中指纹走声明式修复算子，只有语义问题才升级到模型。

两条必背的高频指纹：

- `Invalid SDK hash`（00308018）——**工具链缺陷，不是项目的错**。host `dart-sdk` 校验 `dart-sdk-ohos` 的产物，build ID 不可能一致。加 `--no-tree-shake-icons`，**默认就带**，别等失败再重试。
- `ohpm install failed`（00306053）——**多半是假性失败**。报错文案说"Verify the Internet connection"，实际网络和仓库都正常。先无条件重跑一次 ohpm。

---

## 仓库结构

```
.deveco/skills/flutter-ohos-expert/   ← 主交付（DevEco Code project 级 Skill）
├── SKILL.md                          入口：四阶段流程、闸门判据、ArkTS 契约速查
├── FILES.md                          文件清单（官方白名单机制）
├── references/                       领域知识，按需 Grep
│   ├── env-matrix.md                 环境支持矩阵
│   ├── arkts-bridge-contract.md      ArkTS 桥接真实契约（源码级）
│   ├── plugin-triage.md              四型判定可执行规则
│   ├── capability-map/               能力映射 + 本地 API 索引
│   ├── pitfall-catalog.md            真机踩坑（只收实测过的）
│   └── criteria-sources.md           判据溯源
├── scripts/                          确定性工具，全 .mjs，零依赖
├── assets/templates/                 ohos 工程 / 桥接 / Ability 骨架
└── evals/evals.json                  官方事实标准用例集
agents/                               4 个子智能体定义
benchmarks/                           10 项目评测基准集
docs/                                 设计方案、课题原文、验收文档
```

---

## 快速开始

```bash
# 环境体检（阶段 1）
node .deveco/skills/flutter-ohos-expert/scripts/doctor.mjs --project . --out .flutter-ohos/doctor.json

# 工程扫描 + 依赖分型（阶段 2）
node .deveco/skills/flutter-ohos-expert/scripts/scan_project.mjs --project . --out .flutter-ohos/project-graph.json
node .deveco/skills/flutter-ohos-expert/scripts/triage_plugins.mjs --graph .flutter-ohos/project-graph.json --out .flutter-ohos/triage.json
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

Apache-2.0