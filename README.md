# 鸿蒙Flutter开发专家 SKILL

![Flutter → HarmonyOS。鸿蒙Flutter开发专家 SKILL](docs/images/migration-banner.jpg)

**用 Flutter 开发 HarmonyOS 应用与插件，从创建工程走到 HAP 构建与真机验证。**

在 Codex、Claude Code 或 DevEco Code 中使用，覆盖新应用开发、已有鸿蒙工程迭代、插件开发和存量项目迁移。

- **开发应用** · 从零创建鸿蒙 Flutter 工程，开发页面和业务功能，构建 HAP 并在真机上调试。
- **开发插件** · 选用兼容鸿蒙的依赖，为 Flutter 插件接入平台能力，用 ArkTS 实现桥接并验证回调。
- **迁移项目** · 只读评估现有依赖，补齐鸿蒙工程配置，逐项验证原有功能和降级表现。

[快速开始](#快速开始) · [手动安装](#手动安装) · [适配案例](docs/published-adapters.md) · [验收报告](docs/feature-capability-baseline.md)

## 快速开始

用 **Codex、Claude Code 或 DevEco Code** 打开你的 Flutter 项目，复制下面这句话。

> 请按原仓库 <https://atomgit.com/zacksleo/flutter-ohos-expert-agent> 的说明，将 `flutter-ohos-expert` 安装到当前项目，运行 `doctor.mjs` 检查环境并列出缺失项和解决方法，不要自动安装 SDK。

环境检查需要 **Node.js 22+**。开发和构建前请准备 [鸿蒙版 Flutter、DevEco Studio 与 HarmonyOS SDK](.agents/skills/flutter-ohos-expert/references/env-matrix.md)。如果还没有项目，在终端运行 `flutter create --platforms ohos my_app`，再用智能体打开生成的 `my_app`。

## 从开发到真机验证

1. **检查环境** · 确认 Flutter、SDK 和构建工具能否使用，按报告中的建议补齐缺项。
2. **分析工程与依赖** · 检查平台目录和插件兼容性，找出可以直接使用的插件、鸿蒙替代包和需要桥接的能力。
3. **实现功能与平台能力** · 在 Flutter 工程中开发页面和业务功能。按需更新 `ohos/` 配置，复用适配资产或用 ArkTS 实现平台通道。
4. **构建并验证** · 构建 HAP，验证设备启动、插件调用和页面交互。报告逐项记录原能力、显式降级和证据不足的情况。

| 你要做的事 | 可以这样问 |
| --- | --- |
| 开发新应用 | “用鸿蒙版 Flutter 创建一个待办应用，实现新增和勾选功能，构建 HAP 并验证页面交互。” |
| 给鸿蒙应用加功能 | “给当前 Flutter 鸿蒙应用加一个设置页并保存主题选择，检查依赖兼容性后在真机上验证。” |
| 开发 Flutter 插件 | “给这个 Flutter 插件新增鸿蒙实现，接入 ArkTS 平台通道，并测试 Dart 侧收到的回调值。” |
| 评估现有项目 | “用 flutter-ohos-expert 只读分析项目，列出可直接使用、可换源和需要桥接的依赖。” |
| 排查插件故障 | “真机调用插件时报 MissingPluginException。检查插件注册、通道名和 ArkTS 实现。” |

[真机运行](docs/images/deveco-cli-1.png) · [插件适配](docs/images/deveco-cli-2.png) · [桥接生成](docs/images/deveco-cli-3.png)

## 手动安装

在仓库的 **Releases** 下载 `flutter-ohos-export-v<版本>.zip`，使用同页的 `.sha256` 校验后解压。也可以直接复制仓库里的 [flutter-ohos-expert 目录](.agents/skills/flutter-ohos-expert/)。

| 宿主 | 项目根目录下的安装位置 |
| --- | --- |
| Codex | `.agents/skills/flutter-ohos-expert/` |
| Claude Code | `.claude/skills/flutter-ohos-expert/` |
| DevEco Code | `.agents/skills/flutter-ohos-expert/` 或 `.deveco/skills/flutter-ohos-expert/` |

把 `SKILL_DIR` 设为安装目录的绝对路径，在 Flutter 项目根目录运行。

```bash
node "$SKILL_DIR/scripts/doctor.mjs" --project .
```

`gate.open` 为 `true` 时可继续分析项目。若为 `false`，按失败项的 `nextActions` 补齐环境后重跑。

## 参考资料

[分阶段操作指南](.agents/skills/flutter-ohos-expert/SKILL.md) · [常见问题](.agents/skills/flutter-ohos-expert/references/pitfall-catalog.md) · [验收基线](docs/acceptance-baseline.md) · [设计方案](docs/design-proposal.md) · [MIT 许可](LICENSE)
