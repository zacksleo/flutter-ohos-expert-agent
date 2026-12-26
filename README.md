<h1 align="center">
  <img src="docs/images/logo.png" width="44" align="absmiddle" alt="">
  鸿蒙Flutter开发专家 SKILL
</h1>

![从 Flutter 到鸿蒙 · 环境检查、依赖分析、插件适配、构建验证](docs/images/banner.jpg)

把现有 Flutter 应用迁到 HarmonyOS。先看哪些插件需要适配，再让智能体生成 ArkTS 桥接代码、构建 HAP 并在设备上验证。

## 一句话安装

在 **Codex、Claude Code 或 DevEco Code** 中打开 Flutter 项目，把下面这句话发给智能体。

> 请按原仓库 <https://atomgit.com/zacksleo/flutter-ohos-expert-agent> 的说明，将 `flutter-ohos-expert` 安装到当前项目，运行 `doctor.mjs` 检查环境并列出缺失项和解决方法，不要自动安装 SDK。

运行检查需要 **Node.js 22 或更高版本**。构建前请准备好 [鸿蒙版 Flutter、DevEco Studio 和 HarmonyOS SDK](.agents/skills/flutter-ohos-expert/references/env-matrix.md)。

## 安装后怎么用

**先评估工作量**

> 用 flutter-ohos-expert 只读分析当前项目。哪些依赖可以直接用，哪些有鸿蒙替代包，哪些需要写桥接？列出暂时无法支持的功能，先不要改文件。

**开始迁移**

> 按刚才的方案适配鸿蒙，补齐 ohos 工程和插件实现，构建 HAP。把构建结果和真机验证结果分开列出，标明哪些功能还没测。

**排查真机报错**

> 应用能启动，但调用插件时报 MissingPluginException。请核对插件注册、通道名和 ArkTS 实现，指出出错位置并给出验证步骤。

[查看插件与应用适配案例](docs/published-adapters.md) · [真机运行截图](docs/images/deveco-cli-1.png) · [插件适配截图](docs/images/deveco-cli-2.png) · [桥接生成截图](docs/images/deveco-cli-3.png)

## 安装到任意智能体宿主

手动安装时，将 [flutter-ohos-expert](.agents/skills/flutter-ohos-expert/) 整个目录复制到下表中的位置。也可以从 Releases 下载 `flutter-ohos-export-v<版本>.zip`，校验同页的 `.sha256` 后解压。

| 宿主 | 项目根目录下的安装位置 |
| --- | --- |
| Codex | `.agents/skills/flutter-ohos-expert/` |
| Claude Code | `.claude/skills/flutter-ohos-expert/` |
| DevEco Code | `.agents/skills/flutter-ohos-expert/` 或 `.deveco/skills/flutter-ohos-expert/` |

把 `SKILL_DIR` 设为实际安装目录的绝对路径，在项目根目录运行 `node "$SKILL_DIR/scripts/doctor.mjs" --project .`。

输出中 `gate.open` 为 `true` 时可以继续分析项目。若为 `false`，按失败项的 `nextActions` 补齐环境后重新检查。

## 参考资料

[分阶段操作指南](.agents/skills/flutter-ohos-expert/SKILL.md) · [插件判定流程](docs/images/fig4-triage.png) · [常见问题](.agents/skills/flutter-ohos-expert/references/pitfall-catalog.md) · [设计方案](docs/design-proposal.md) · [验收基线](docs/acceptance-baseline.md) · [MIT 许可](LICENSE)
