# 开发期协作约定

本文件约束**仓库 Contributor**，不是给用户看的。运行时行为约定在 `SKILL.md`。

## 一、本仓库是什么

一个 **符合 Agent Skills 开放标准的 Skill 包**（主落点 `.agents/skills/`，可装到 Codex / Claude Code / DevEco Code）：把「Flutter 工程迁到鸿蒙」收敛成四阶段流水线。

- 主交付在 `.agents/skills/flutter-ohos-expert/`（Codex 的项目级 Skill 目录，也是本仓库选定的规范落点；Claude Code 用 `.claude/skills/`、DevEco Code 也扫描 `.agents/skills/` 与 `.deveco/skills/`）。
  该目录是**自包含的 Skill 包**，符合 Agent Skills 开放标准（`SKILL.md` + `scripts/` + `references/` + `assets/`）。
  **本仓库是开发源码，不预设宿主目录**：装到 Codex（`.agents/skills/`）、Claude Code（`.claude/skills/`）或 DevEco Code（`.agents/skills/` / `.deveco/skills/`）的哪个目录
  由使用者决定，见 README「安装到任意智能体宿主」。脚本命令统一用 `$SKILL_DIR`，不许硬编码仓库布局；
  `evals/evals.json` 被 `run_evals.mjs` 与 `acceptance_scorecard.mjs` 直接读取，不得移出 Skill 目录。
- `agents/` 是 4 个子智能体定义，`benchmarks/` 是评测基准集，`docs/` 是设计与验收文档。
- **交付物自包含**：`clone` 下来即可用，不依赖任何外部 Skill、外部仓库或联网文档。

## 二、改代码前必须知道的六条

**① `.mjs`，不 spawn shell，不引第三方依赖。**
理由：Windows 上 `.sh` 不可用；shell 会引入引号转义与 PATH 展开的平台差异；`.mjs` 的 JSON 输出才是下游可消费的。Node ≥ 22 是 DevEco Code 自身的前置，不额外增加负担。

**② 每个脚本必须输出结构化 JSON，每条判定必须带 `evidence`。**
人读文本无法被下游消费，也无法在验收时逐条复核。`evidence` 要留下**可复核的原始证据**：实际执行的命令、原始输出片段、读到的文件路径与取值。

**③ 判据写成可执行断言，不写成文字。**
凡是能写成 `if` 的判断，就不要写成「应当注意」。每条断言配一个**负向单测**——构造一个"本应被这条断言拒绝"的输入，断言必须触发。判据写错则测试红，这是把文字判据变成工程资产的唯一办法。

**④ 模板内联，不运行时读外部文件。**
代码生成模板必须逐字节确定，不能运行时读 Markdown 再让模型解释——那等于把确定性交还给模型。

**⑤ 没有实测过的东西不许进 `pitfall-catalog.md`。**
只收"复现过并修好"的条目，且必须标明来源：`【真机】`（贴异常栈或 hilog）或 `【自检/审计】`（贴可复跑命令 + 实际输出）。**两者都不是"没实测"** —— 能被写成一条会红的断言，比真机上偶发一次更硬。报告里不许写「预计可行」「理论上支持」。
这条规则由 `selftest_all.mjs` 的 **SA7** 强制执行（编号 ≥ 59 的条目漏标即红），编号连续性由 **SA6** 守。

**⑥ 不引用外部仓库地址。** 唯一例外是 `README.md` 顶部「原仓库」那一行——那是本仓库自身地址，由 `docs/delivery-checklist.md` §5.1 的断言守着（出现次数必须恰好 1）。
判据的出处与核实方式记在 `references/criteria-sources.md`，正文只写结论。任何文档里都不出现外部仓库 URL。

## 三、四个阶段各自的改动禁区

| 阶段 | 可以改 | 不许碰 |
|---|---|---|
| 1 环境就绪 | 探针、判据、自愈动作 | 工程源码、`ohos/` 配置 |
| 2 形态判定 | 扫描、分型、计划生成 | 任何文件写入（**这一阶段必须只读**） |
| 2′ 脚手架 | `ohos/`、`pubspec.yaml`、`build-profile.json5` | Dart 业务代码 |
| 3 桥接生成 | 插件 `ohos/` 实现、插件 `pubspec.yaml` | 宿主工程 Dart 代码 |
| 4 验证收敛 | 声明式修复算子、指纹库 | 语义问题不许靠改代码绕过（如 `--no-tree-shake-icons` 类问题） |

**阶段 2 必须只读**，这条是硬的。判定阶段一旦开始写文件，"判得对不对"就再也无法独立复核了。

## 四、新增判据的准入流程

1. **找到一手依据**。只接受四类：代码级契约（embedding har 源码、`ohos_plugins_manager.dart`、官方 `plugin/ohos.tmpl`）、工具链行为（实测命令与输出）、环境事实（`sdk-pkg.json`、`.d.ts` 元数据）、运行时行为（真机日志与控件树）。
2. **找到第二处独立证据**。至少两条独立证据指向同一结论才能固化。
3. **写成断言 + 负向单测**。测试不通过就不许合并。
4. **记入 `criteria-sources.md`**：出处、核实方式、复现命令。
5. 若是踩坑，同时进 `pitfall-catalog.md`（现象 / 复现条件 / 根因 / 判别 / 修法 / 是否可自动化）。

## 五、提交约定

```
<type>: <摘要>
```

`type` 取 `feat` / `fix` / `docs` / `refactor` / `test` / `chore`。摘要写做了什么，不写「update」这类空话。

**提交前自检**（详见 `docs/delivery-checklist.md`）：

- `node scripts/doctor.mjs` 能跑完，输出合法 JSON
- 新增/修改的断言有对应负向单测，且测试通过
- 全量 `grep` 过一遍被删章节的编号与交叉引用，无悬空
- 没有把内部审计留痕、外部仓库地址写进要提交的文件

## 六、四套编号不跨段复用

踩坑与判据按阶段分四套编号，**同号不复用**：

| 前缀 | 归属 |
|---|---|
| `P1`–`P29` | 生产侧（Flutter/鸿蒙工程与工具链） |
| `E1`–`E7` | 环境侧（SDK 安装、路径、依赖解析） |
| `C0`–`C10` | 签名判定链 |
| `CP1`–`CP14` | 消费侧（插件、通道、桥接） |

新增条目从各自段的最大号往后接，不要跨段借号——跨段借号会让「P12 是什么」在不同文档里指两件不同的事。

## 七、不要做的事

- ❌ 不要在 Skill 目录下加 `.version` 文件。它是"目录归程序所有"的唯一标记，加进去下次升级会被删除。
- ❌ 不要把 Skill 放进宿主不扫描的目录（例如某些工具的 `.opencode/skills/`）。放入前确认该宿主的 skills 扫描路径列表。
- ❌ 不要写入 `~/.local/share/deveco/skills/`（DevEco Code 的运行时产物目录，每次版本变更会被清空重建）—— 需要全局安装时用对应的用户级 skills 目录。
- ❌ 不要让 `SKILL.md` 的 frontmatter `name` 与目录名不一致。IDE 按目录名建索引再与 frontmatter 做 join，不一致会导致 Skill 从 `/` 弹窗消失、启用开关失效（CLI 不报错，所以是"CLI 能用、IDE 坏掉"的隐蔽故障）。
- ❌ 不要在没有 `description` 的情况下提交 `SKILL.md`。无 description 的 Skill 会被**静默过滤，永远到不了模型**。