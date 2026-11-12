# l3_localsend — 阶段 2 重跑记录（2026-11-12）

LocalSend（`localsend/localsend`）是**pub workspace**（Dart 3.6+ 的 monorepo）：根
`pubspec.yaml` 只有 `workspace: [app, packages/...]`，真应用在 `app/`。这一轮把
`project-graph.json` 与 `triage.json` 换成了修复后的结果，**换来的是实质性的判定质量差异**，
不只是数字变大。

## 一、为什么重跑

11-10 那轮的两个产物是**手工把 `--project` 指到 `app/`** 才跑出来的。指工程根会得到
`dart_files: 0 / packages: 0`，因为扫描器当时把"工程根"当成"应用包"（P-65）。

这不是一次配置失误，而是工具缺陷：**任何一个 pub workspace 工程都会被同一个错误扫成空。**
修完之后，指根与过去手工指 `app/` 的六个关键指标**完全一致**（实测）：

| | 手工 `--project .../app`（旧办法） | `--project ...`（修复后） |
|---|---|---|
| `project.name` | localsend_app | localsend_app |
| `dart_files` | 342 | 342 |
| `dart_loc` | 144218 | 144218 |
| `packages` | 66 | 66 |
| `channels` | 5 | 5 |
| `invoke_sites` | 31 | 31 |
| `platform_branches` | 174 | 174 |

## 二、判定质量的实际变化

| 指标 | 11-10（旧） | 11-12（修复后） |
|---|---|---|
| `evidenceIncomplete`（看不到源码的包） | **39 / 66** | **0 / 66** |
| `srcDirSource` 命中 `package-config` | 0 | **64** |
| `srcDirSource` 落到 `pub-cache(by-name)` 猜目录 | 25 | 0 |
| `unresolved`（未判定） | **50** | **3** |
| `coverage` | 0.242 | **0.955** |
| `T1`（纯 Dart） | 15 | 38 |
| 类型分布 | T1=15, 未判定=50 | **T0=12 T1=38 T2=5 T3=6 T-PLAT=2** |

**关键不是"未判定从 50 降到 3"，而是为什么降。**

旧结果里 39 个包 `srcDir=null`（`evidenceIncomplete=true`）。按本项目的纪律
"看不到源码不得判 T1"，它们只能全部标成"待定"——于是 `unresolved=50`，
Gate 2 关闭，理由是一长串包名。**但工程本身没有那么多"判不了"的依赖**，
是扫描器没找到它们的源码。

根因是 `package_config.json` 的位置：workspace 工程只把它放在**仓库根**的
`.dart_tool/`，成员目录 `app/.dart_tool/` 里只有 `dartpad/` 与 `pub/` 两个空壳目录。
旧代码只查 `projectDir/.dart_tool/`；手工指 `app/` 时就变成查 `app/.dart_tool/`，
**依然拿不到**，只能退回"按名字猜 pub-cache 目录"（25 个包），猜不到的就记 39 个残缺。

修法是查三个位置（`appDir` / `projectDir` / `appDir` 的父级），并把实际用到的路径写进
`depsResolved.packageConfigUsed` —— 现在这个字段明确指向
`.../l3_localsend/.dart_tool/package_config.json`。

**结论：50 → 3 不是"放宽了判据"，是恢复了本该看见的源码。**

## 三、仍关闭 Gate 2 的 3 项（真实未判定）

```
image_picker      — 联邦插件 hub，平台实现包未定位（N10）
in_app_purchase   — 同上
share_handler     — 同上
```

这三条是**真正的未判定**，不是扫描缺陷：它们是通过 `default_package` 间接引用平台实现的
hub 包，`triage` 按 NEVER 断言 N10 拒绝在看不到平台实现时下结论。要判它们，
需要让 `package_config` 能解析到对应的 `*_android` / `*_ios` 实现包（本机 pub cache 里
版本可能不齐），或人工确认。

**这三条不许被"优化掉"。** 它们是 N10 在正常工作的证据。

## 四、仍然阻塞在阶段 2 之后的三件事

1. **`flutter pub deps` 需要正确版本的 SDK**。工程 `.fvmrc` 要求 `3.47.9`，本机
   `oh-3.35.7-release` 是 Dart 3.9.2，跑 `pub deps` 直接 version solving failed。
   用 `nutpi/3.47.9-ohos-1.0.0` 才跑得起来 —— 这是**环境事实**，不是工具缺陷，
   但 `scan_project` 应当把"用了哪个 flutter"写进证据（现已写：
   `depsResolved.executedCommand` + `executedIn`）。
2. **三个 git 依赖拉不到**（网络受限）：
   ```
   git clone --mirror https://github.com/localsend/permission_handler_windows_noop.git
   fatal: unable to access ...: Error in the HTTP2 framing layer
   ```
   这三个都是 `dependency_overrides`，且全是 **Android/Windows 平台专用**包
   （`device_apps` / `pasteboard` / `permission_handler_windows`），与鸿蒙无关。
   移除它们后 `flutter pub get` 成功（"Changed 3 dependencies!"，122 个包）。
   **但 `app/pubspec.yaml` 已从 `/tmp/l3_pubspec.bak` 原样恢复** —— 交付物里的工程
   必须保持上游原貌，不许带着 benchmark 的临时改动。
3. **没有真机**：`hdc list targets` 返回 `[Empty]`（11-10 时有 `127.0.0.1:5555`）。
   阶段 4 的设备验证无法进行。

## 五、产物说明

| 文件 | 生成时间 | 说明 |
|---|---|---|
| `doctor.json` | 11-10 | 未重跑（环境未变） |
| `project-graph.json` | **11-12** | 修复后重跑，`layout=workspace`、`appDir=.../app` |
| `triage.json` | **11-12** | 基于上一行，`coverage=0.955`、`unresolved=3` |

`project-graph.json` 的 `depsResolved.ok` 为 `false`（`exit-nonzero`，原因见 §四.2 的 git 失败），
所以 66 个包是**从 pubspec 声明 + package_config 重建**的，不是 `pub deps` 的输出。
这一点必须如实保留：`packages` 数量对得上，但依赖**版本**来自 pubspec 约束而非解析结果，
`transitive` 因此为 0。等网络或 git 依赖可用后应重跑一次，把 `transitive` 补上。