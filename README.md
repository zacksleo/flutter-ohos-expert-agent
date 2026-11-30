# Flutter 鸿蒙版开发专家智能体

把「Flutter 工程迁到 HarmonyOS」收敛成一条**有闸门、可归因、可复现**的四阶段流水线。
以 Agent Skills 开放标准交付，`clone` 即用：主交付在 `.agents/skills/flutter-ohos-expert/`，
自包含 `SKILL.md` + `scripts/` + `references/` + `assets/`，可装到 Codex / Claude Code / DevEco Code。

---

## 仓库

- **原仓库**：<https://atomgit.com/zacksleo/flutter-ohos-expert-agent>（本 Skill 的唯一源码仓库）
- **发布包**：Releases 页的 `flutter-ohos-export-v<版本>.zip`，内容等于 `.agents/skills/flutter-ohos-expert/`，同页附 `.sha256`。
- **已发布适配仓库**：**31 个**，全部托管在 `shaohushuo` 组织——18 个三方库/插件 + 13 个完整项目，逐个登记原仓库 URL、上游 commit 与验证级别，见 [`docs/published-adapters.md`](docs/published-adapters.md)。

---

## 当前基线

- 测试宿主：**HarmonyOS PC 真机**，直接 `flutter build hap`、签名、安装、冷启，不使用模拟器。
- 测试总量：插件去重后 **195 个**、设备实测 **141 个**（OK 64 / PARTIAL 23 / BLOCKED 3 / FAIL 51）；完整项目流水线 **22 个**（去重后的 `pipeline.json`），冻结验收分母 **10 个**，已发布 **11 个**。
- 验收基线：**HarmonyOS 7.0.0.115(SP11C00E103R12P2)（API 26）/ ohos-arm64**（`hdc shell param get const.product.software.version` 实测），Flutter `3.50.0+ohos-1.3.2` / Dart `3.14.0`。
- **HarmonyOS 6.0 尚未验证**：先冻结 API 26 结论，再做 6.0 专项。

### macOS 兼容性（2026-11-28 / 11-30 实测）

在 macOS 15.4.1 / arm64、DevEco Studio（`/Applications/DevEco-Studio.app`）、
fvm Flutter `3.50.0+ohos-1.0.0` / `3.50.0+ohos-1.3.2`、官方模拟器 `127.0.0.1:5555`（API 26）上验证：

- `doctor.mjs` 31 项检查可跑完，Gate 1 打开；Flutter 走 fvm、hdc 走 DevEco 内置 SDK 均可自动解析。
- `verify_device.mjs` 完成安装 / 冷启 / hilog 免疫 / uitest 控件树 / 截图（V1–V8），不依赖 `ohos-local` 这个名字。
- `run_pipeline` 把「flutter 设备 id」与「hdc target」当两套命名空间：`flutter -d` 用
  `flutter devices --machine` 选出的 `ohos-local` / `127.0.0.1:5555`；防息屏/解锁只用
  `hdc list targets` 报出的 target（PC 上是 `127.0.0.1:38381`）。`--device` 只给 flutter，
  `--hdc-target` 才改 hdc；两者恰好同名（macOS 模拟器）时才复用。
- 已知 SDK 发布问题：`3.50.0+ohos-1.0.0` 的 `bin/internal/dart-sdk-url.ohos` 把 tag 里的 `+` 写成
  `%252B`，AtomGit 当前路由要求 `%2B`，导致 `flutter precache --ohos` 三档工件 404。
  `doctor` 的 `env.flutter.ohos_artifacts` 会点名缺失项并打印修复命令；修好 URL 后重跑
  `flutter precache --ohos` 即可（本机实测 6 个变体约 8 秒补齐）。
- 干净工程冒烟（2026-11-28 实测）：`flutter create --platforms ohos` 后执行
  `flutter build hap --release --no-tree-shake-icons --no-codesign` 成功产出 24.9MB 未签名 hap；
  `--codesign` 需要 AGC 登录或 DevEco Studio 里保存 Signing Configs，非编译问题。
- **AGC 授权后签名可用（11-30 实测）**：`signingConfigs: []` 时 `flutter build hap` 会打开浏览器等
  AGC 授权；完成“允许 DevEco CLI 访问华为账号”后，auto-sign 会把 `signingConfigs` 写进
  `ohos/build-profile.json5`，随后 `entry-default-signed.hap` 构建成功。
  `build.mjs` / `e2e_probe` 仍保留快速中止（命中提示后 **3–6 秒**返回），用于未授权/换机器场景，
  不再白等 15/25 分钟。
- **signed debug 链路已通过（11-30 实测）**：signed debug HAP 安装/冷启成功；
  `verify_device` 9 pass / 0 fail / 2 skip，V2b 通过并等价替代 V2，**Gate4(device) 打开**；
  signed debug 探针跑移动端 smoke **3/3 PASS**。
- **release AOT 仍受上游工件限制（11-30 实测）**：`3.50.0+ohos-1.0.0 / 1.3.2 / 1.3.3` 的
  `ohos-arm64-release/darwin-x64/gen_snapshot` 是 x86_64，构建出的 `libapp.so` 也是 x86-64，
  arm64 模拟器启动报 `Snapshot not compatible ... x64 macos vs arm64 ohos`。
  `build.mjs` 已新增 S4 后置检查，把这种「能装但必崩」的包在构建期判红（B43/B46）；
  检查覆盖**所有** `arm64-v8a/app.so`，不能只按本轮 mtime 过滤——增量构建会复用旧 x86-64
  app.so 并重新打包（本轮实测曾漏检一次）。release 验收请用 arm64 OHOS 主机或已修复的
  arm64 引擎工件。
- **debug 可跑通（11-30 实测）**：`flutter build hap --debug` 在 arm64 模拟器正常启动；
  signed debug HAP 的 `verify_device` V1/V3–V8 + V2b 全部通过（V2 由 V2b 等价替代），
  Gate4 打开；signed debug 探针移动端 smoke **3/3 PASS**（双行标题 + 分类卡片 + 非白屏）。
  若临时用 `--no-codesign`，模拟器也能安装 unsigned HAP，但 V2b 会如实失败，不能据此
  宣称 Gate4 打开。
- **清单与形态绑定（11-30 实测）**：桌面版 l1_patterns 8 条清单在手机屏上只有 2/8
  （标题是两行、模式名在二级页）；换形态要换清单，见 P-295。
- 完整命令与证据：`docs/macos-test-report-20261130.md`。
- Intel macOS 不支持官方 OHOS 模拟器（`probePlatform().emulatorSupported=false`），
  需要真机或 arm64 Mac。

---

## 当前状态（全部可复算）

| 指标 | 当前值 | 复算入口 |
|---|---|---|
| 验收记分卡（工程准备度） | **100%（104/104）** | `acceptance_scorecard.mjs` |
| 编译成功率（严格口径 / 全量分母） | **10/10（100%）** | 同上 |
| 功能完备度 | **10 项目 = 100%**（累计 56/56 项全部「可用或显式降级」） | `eval_report.mjs` |
| 人工修复（严格口径） | **0 处（10/10 项目已测）** | `acceptance_scorecard.mjs` |
| 已 accept 项目 | **10/10**（`l1_patterns`、`l1_sidekick`、`l1_xiaozhi`、`l2_deer`、`l2_v2ex`、`l2_wonderous`、`l2_vernet`、`l3_proxypin`、`l3_gallery`、`l4_hybrid`，完整 `pipeline.json`） | 同上 |
| 基准集 | **10 个（已冻结 frozen=true）**，L1/L2/L3/L4 = 3/4/2/1 | `benchmark_audit.mjs` |
| 测试友好度 | **9/9 上游成员 = strong**（≥9/11） | `benchmark_audit.mjs` |
| 能力族 | 40 个，6/6 canonical，40 high / 0 medium / 0 low | `capability_map_audit.mjs` |
| 能力映射 SDK 对照 | 70/70（module / syscap 全命中本地 `api-index`） | `capability_map_audit.mjs --api-index` |
| 能力族真机验证 | **40/40（100%）**（media.barcode-scan：QRView 生命周期 9/9 PASS、单次扫码取消回传 -1、预览帧按 NV21 被 ScanKit 接受） | `capability_map_audit.mjs` |

| 全量自检 | **1106 条 / 35 脚本，0 失败** | `selftest_all.mjs` |


> **两条口径必须说清：**
> 1. **记分卡测工程准备度，不是验收达成率。** 分母固定为基准集 10 个项目，没跑、没产物一律计 0，不给「未涉及」豁免；三指标是否达成以 `acceptance` 字段为准。
> 2. **编译成功 10/10，accept 也是 10/10。** 2026-11-28 换员：`l2_rain`（Isar 无 `ohos_arm64` 实现）与 `l3_smoothapp`（`rive_native` 无 OHOS 渲染上下文、停在 splash）移入 `excluded`，由 `l2_vernet`、`l3_gallery` 替换；两者均以完整流水线 accept（含设备安装/冷启、功能断言、人工修复审计）。
>
> 10 个 accept 全部来自完整 `pipeline.json`（`missingStages=[]`、`manualEdits=0`），功能断言合计 **56/56**：
> `l1_patterns` 8/8、`l1_sidekick` 9/9、`l1_xiaozhi` 5/5、`l2_deer` 6/6、`l2_v2ex` 6/6、
> `l2_wonderous` 7/7、`l2_vernet` 3/3、`l3_proxypin` 6/6、`l3_gallery` 3/3、`l4_hybrid` 3/3。
> 证据在 `benchmarks/results/` 各项目最新一轮目录，分段产物不算 accept。

---

## 验收三指标

| 指标 | 口径 | 当前 |
|---|---|---|
| **构建成功率** | `flutter build hap --release --no-tree-shake-icons` 退出码 0 且签名校验通过，分母 = 基准集 10 | **10/10（100%）** |
| **功能完备度** | （已确认可用 + 已显式降级）/ 功能清单总数，不允许「未知」残留 | **10 项目 = 100%（56/56）** |
| **人工修复数** | 全流程人工改动行数，目标 0 | **0 处（10/10 已测）** |

三条都要能被第三方按 `evidence` 逐项复算；未实测的项目按「未完成」计，不按 0 处、100% 或 null 以外的值计入。

---

## 基准集：优选的 10 个测试友好成员

选型不是凑数，是**先过七道闸，再按测试友好度排序**（`benchmarks/projects.yaml` + `benchmark_audit.mjs`）：

```
G1 运行时准入：env 在 API 26 已验证运行时有解
G2 真实解析  ：本机 flutter pub get 退出码 0
G3 干净上游  ：上游不含 ohos/（保证适配工作量可归因）
G4 许可      ：MIT / Apache-2.0 / BSD-3-Clause / BSD-2-Clause
G5 规模      ：lib codeLines 达标且口径可复算
G6 上游可分析：dart analyze lib 无 error（平台增量须逐条归因豁免）
G7 blocker 分散：同一上游 blocker 在分母里最多 1 个未修复成员
```

**测试友好度**（`testabilityOf()`）把「对测试有利」变成可复算分数——G1 准入 3 + G2 pubGet 3 + G6 analyze 2 +
插件区间 1 + 实测 loc 1 + blocker 有界 1，满分 11，`strong ≥ 9 / ok ≥ 6 / weak < 6`。未知一律不加分（没测 ≠ 有利）。

**建议验收顺序**由 `acceptanceOrder()` 算出（`stats.selection.order`）：**tier 升序 → 友好度降序 → 插件数升序 → loc 升序 → id**。
先跑小工程把判定链跑通，再压规模；未知或写错的 tier 一律排最后，不许插队。

| 顺序 | 项目 | 层 | lib codeLines | 直接插件 | 友好度 | 备注 |
|---|---|---|---|---|---|---|
| 1 | `l1_patterns` | L1 | 6,673 | 1 | **11 strong** | 已真机 E2E 8/8，最小闭环 |
| 2 | `l1_sidekick` | L1 | 10,641 | 11 | **11 strong** | 已真机 uitest 9/9（window_manager + flutter_acrylic） |
| 3 | `l1_xiaozhi` | L1 | 11,006 | 14 | **11 strong** | 轻量 + 插件面，已真机验收 5/5 |
| 4 | `l2_vernet` | L2 | 21,714 | 13 | **11 strong** | 网络扫描器；已真机 app-probe 3/3（语言页 → 德语切换 → Weiter） |
| 5 | `l2_v2ex` | L2 | 19,398 | 15 | **11 strong** | 中等规模，已真机 uitest 6/6 |
| 6 | `l2_wonderous` | L2 | 23,407 | 5 | 10 strong | 插件面偏窄（5 < L2 区间 8），已真机 uitest 7/7 |
| 7 | `l2_deer` | L2 | 16,604 | 11 | 10 strong | 2 个 blocker，均登记修复算子；已真机 6/6 |
| 8 | `l3_gallery` | L3 | 77,970 | 2 | **11 strong** | 78K 行桌面图库；已真机 app-probe 3/3（首屏 → Shrine → 返回） |
| 9 | `l3_proxypin` | L3 | 69,402 | 9 | **11 strong** | 大工程，已真机 6/6（30 插件、1 处平台增量豁免） |
| — | `l4_hybrid` | L4 | 74（实测，Dart lib） | 0 | —（自建） | module + `.ohos` 宿主，已真机 accept 3/3（FlutterAbility 生命周期 + MethodChannel 双向通） |

- **9 个上游成员全部通过 G1–G7**，测试友好度全部 `strong`；两个 10/11 的短板分别写死在表里，不藏。
- **规模口径**：`lib/**/*.dart` 代码行，排除空行、注释、`*.g.dart`、`*.freezed.dart`、生成目录。
  9 个上游实测中位数 **19,398** 行；`l4_hybrid` 为自建样板（Dart lib 实测 74 行，考察能力面覆盖而非规模），单列、不计入该中位数。
- **替换 / 补足原则**：只在「实测过 G1–G7 且友好度不低于被换者」时替换成员；
  未完成完整闸门评审的候选（`benchmarks/_cache/` 里的备选）**不得未经实测直接进分母**。
  换人是为了让分母每一格都可到达，不是为了把失败藏起来。

---

## 四阶段流水线

```
① 环境就绪          ② 形态判定           ②′ 脚手架          ③ 桥接生成          ④ 验证收敛
doctor.mjs    →   scan + triage    →   patch_ohos    →   gen_bridge    →   build → fix → verify
   Gate 1            Gate 2              Gate 3            Gate 3             Gate 4
空工程能装能跑     零"未判定"          骨架全合法        每条映射带置信度    可复现 + 零人工修复
```

顺序不可颠倒，失败必须归因回所属阶段。环境没就绪就动手，后续失败会被算成「迁移能力」问题；
判定没做完就生成，会把纯 Dart 包当插件白改一遍。

核心判定是一条三级链：

```
判定 A 有没有原生实现？ ── 无 ──► T1 纯 Dart（仍须查 Platform.isXxx 裸分支）
        │有
        ▼
判定 B 生态已适配？ ── 有 ──► T0 换源（透明换源 / 换 import / 换 API 三档）
        │无
        ▼
判定 C 鸿蒙有对应能力？ ── 有 ──► T2 生成桥接
        │无
        ▼
   T3 显式降级
```

**判得准 T1，工作量砍一大半**：10K 行工程往往直接依赖十几个、传递依赖几十个包，大部分是纯 Dart。

---

## 已实测适配资产

`assets/adapters/` 收录 15 个在 API 26 真机跑通的插件实现，按「包名 + 版本」锁定并逐文件校验 sha256；同一资产内 Dart 通道必须被 ArkTS 实现（A10）：

| 包 | 版本 | 作用 |
|---|---|---|
| `flutter_install_referrer` | 2.1.1 | 补齐 ohos/ 实现，保持原 MethodChannel 契约 |
| `speech_to_text` | 7.5.0 | 语音识别桥接；未迁移能力返回可诊断的 `UnimplementedError` |
| `permission_handler_ohos` | 0.0.8 | 补齐主包使用的 `flutter.baseflow.com/permissions/methods` 通道 |
| `window_manager` | 0.5.2 | 桌面窗口装饰 / 尺寸限制 / 背景色 / 最大化状态；Sidekick 首帧依赖 |
| `flutter_acrylic` | 1.1.4 | 窗口背景色与装饰可见性；模糊效果未验证，显式不伪装 |
| `flutter_secure_storage_ohos` | 1.0.0 | 修复 `readAll()` 用 `split('_')[1]` 截断含下划线 key 的问题（P-255） |
| `open_filex` | 4.7.0 | 平台白名单补 `Platform.isOhos`，放行 OHOS 通道（P-257） |
| `open_filex_ohos` | 4.7.0 | 本地路径与 file URI 分离：存在性检查用路径、Want 用 URI；系统编辑器实测打开（P-257） |
| `geocoding_ohos` | 1.0.0 | 补 `dartPluginClass: GeocodingOhos`，修复联合插件不实例化 Dart 平台实现的空指针（P-261） |
| `printing_ohos` | 1.0.1 | 移除 API 26 已删除的 `print.cancelPrintJob`，打印面板可拉起（P-265） |
| `flutter_timezone_ohos` | 1.0.1 | 统一 Dart/ArkTS 通道名并放宽 Dart SDK 上界；上游与包内 API 双路径真机 5/5（P-268） |
| `file_selector_ohos` | 0.5.0+2 | openFiles 传 maxSelectNumber=100 恢复多选；getDirectoryPath 实现并注册 Pigeon 通道，走 FOLDER 模式 |
| `camerawesome_ohos` | 1.0.0 | 修复 getSizes 整数→double 崩溃、CarouselController 重名；前摄预览/27 档尺寸/JPEG 拍照真机闭环 |
| `qr_code_scanner_ohos` | 1.0.0 | EventHub 单参数回调、resumeCamera 透传 result、三路径补发 onPermissionSet、hasBackCamera 按 back 查询；QRView 生命周期真机 9/9 PASS |
| `flutter_barcode_scanner_ohos` | 1.0.0 | 取消回传 -1 + 单次回传保护；预览档位与相机位置回退；预览帧按 NV21 交 ScanKit（实时对准扫码未闭环，已登记 gap） |

```bash
node "$SKILL_DIR"/scripts/apply_adapter_asset.mjs --project . --write
```

- 只写工程依赖副本的 `ohos/` 与 pubspec，**不手工改 pub-cache**；每次写盘由 provenance 记录。
- 版本不符或任一文件 sha256 不符即拒绝应用，不做「尽力而为」。
- `run_pipeline` 的 `adapters` 阶段固定在 `patch` 之后、`build` 之前；漏跑会让产物缺少实现。
- T0 换源不走资产：例如 `image_picker` 只需在宿主 pubspec 追加 `image_picker_harmonyos: 1.2.4`，零代码生成。

---

## capability-map 当前质量

| 指标 | 当前值 | 说明 |
|---|---|---|
| 能力族文件 | 40 | `*.yaml`（另有 `_index.md` / `_schema.md`） |
| canonical 覆盖 | 6/6 | storage / path / device / network / media / permission |
| 映射 Flutter 包 | 43 | 每个都写明 module / syscap / kit / evidence |
| 映射 syscap | 48 | 全部经本地 `api-index` 核对 |
| 高置信度 | 40（100%） | 有适配包源码行号，或「文档 + API 索引」两处独立证据 |
| 中置信度 | 0 | — |
| 真机运行时验证 | 39（97.5%） | `evidence.runtime` 同时含 device / probe / observed |
| 已知缺口 | 119 | 见各文件 `gaps`，每条写明下一步核实方式 |
| SDK 索引对照 | 70/70 | `--api-index` 逐条校验 module / syscap |

**质量下限已写成断言**：`capability_map_audit.mjs` 的 CM1–CM14 锁结构（canonical、alias 去重、
evidence、syscap 非空、confidence 合法、索引与 schema 一致、high 不得只靠 api-index-only），
CM15–CM19 锁真实索引对照与 high 置信度下限（≥8），CM20–CM21 锁真机证据块完整性
（device / probe / observed 缺一即红）并单独统计 runtime 覆盖率。未提供 `--api-index` 时显式告警
「尚未与 SDK 索引对照」，不静默通过。

**继续提分的方案（按收益排序）**：

1. 40 个能力族已全部 high，39 个已真机验证。仅剩 `media-barcode-scan` 未跑真机，下一步用 ScanKit 图片解码 + 前摄预览补探针。
2. 先补完第五批未闭环的四条：打印只到系统面板（未点「开始打印」）、gal 未回相册查询新增资产、
   upgrade_kit 无可用更新（未走安装/重启）、`resetCustomBrightness()` 未恢复系统亮度。四条都写成真机断言后再计满。
3. `file-picker` 补丁已真机闭环（`assets/adapters/file_selector_ohos/0.5.0+2`）：openFiles 传 maxSelectNumber=100 后勾选 2 项返回 2 个文件；getDirectoryPath 走 FOLDER 模式并注册 Pigeon 通道，返回 `file://docs/...`。剩余 gap 是 document URI 到 POSIX 路径的转换、getSaveLocation 未实现。
4. `media.camera` 补丁已真机闭环（`assets/adapters/camerawesome_ohos/1.0.0`）：前摄预览、27 档 getSizes、532KB JPEG 拍照；剩余 gap 是后摄 7400101（本机无后摄）、hasFlash=false 下补光、录像与图像分析流。
5. 扩能力族：候选 `in-app-purchase` / `bluetooth` / `nfc` / `map` / `push`，先核实适配包与 syscap 再建族；
   每加一族都要求映射数 ≥1、syscap 经索引核对，不凑数。
6. 消化 119 条 gaps：能写成真机探针的转成 `verify_device` 用例，不能验证的降级为明确「不支持」并给替代方案。

---

## 安装到任意智能体宿主

本仓库是 Skill 的开发源码，不是某个宿主的运行时目录。主交付
`.agents/skills/flutter-ohos-expert/` 自包含，装到哪个目录由使用者决定。

| 宿主 | 项目级 skills 目录 |
|---|---|
| Codex / 认 `.agents` 的智能体（推荐） | `<repo>/.agents/skills/` |
| Claude Code | `<repo>/.claude/skills/` |
| DevEco Code | `<repo>/.agents/skills/` 或 `<repo>/.deveco/skills/` |

把整个 `flutter-ohos-expert/` 复制或链接到目标目录即可。最小可带资产：
`SKILL.md` + `scripts/` + `references/` + `assets/`。`agents/` 与 `evals/` 是开发期资产，
但 `run_evals.mjs` 与 `acceptance_scorecard.mjs` 会读 `evals/evals.json`，只带最小资产时不要跑这两个。

命令里的 `$SKILL_DIR` 指 Skill 目录绝对路径（Skill 加载时当前目录通常是目标工程，不是 Skill 目录）。

**不会自动装环境**：Skill 不下载 Flutter-ohos SDK / HarmonyOS SDK，也不改 shell 配置。
`doctor.mjs` 只读体检，缺组件时给 `nextActions` 并关闭 Gate 1。唯一可自动补装的是 `devecocli`
（npm 全局包），且必须显式跑 `--fix`。

---

## 快速开始

```bash
# 阶段 0：基准集校验（先确认分母真实可复现）
node .agents/skills/flutter-ohos-expert/scripts/benchmark_audit.mjs --yaml benchmarks/projects.yaml

# 阶段 1：环境体检
node .agents/skills/flutter-ohos-expert/scripts/doctor.mjs --project . --out .flutter-ohos/doctor.json

# 阶段 2：工程扫描 + 依赖分型
node .agents/skills/flutter-ohos-expert/scripts/scan_project.mjs --project . --out .flutter-ohos/project-graph.json
node .agents/skills/flutter-ohos-expert/scripts/triage_plugins.mjs \
  --graph .flutter-ohos/project-graph.json --out .flutter-ohos/triage.json

# 全量流水线（一条命令跑完 doctor→…→eval）
node .agents/skills/flutter-ohos-expert/scripts/run_pipeline.mjs \
  --project . --manifest benchmarks/features/l1_patterns.json --results benchmarks/results/<run>
```

前置条件：Node ≥ 22、DevEco Studio（含 SDK）、ohos 版 Flutter SDK（`flutter --version` 含 `ohos` 标识）。

---

## 验证命令

```bash
cd .agents/skills/flutter-ohos-expert

# 全量自检（唯一事实源）
node scripts/selftest_all.mjs

# 能力族结构 + 质量下限
node scripts/capability_map_audit.mjs

# 能力映射对照本地 SDK 索引快照
node scripts/capability_map_audit.mjs --api-index references/capability-map/api-index

# 基准集清单 + 测试友好度排名
node scripts/benchmark_audit.mjs --yaml ../../../benchmarks/projects.yaml

# 验收记分卡
node scripts/acceptance_scorecard.mjs
```

---

## 交付标准

三个数字，可被第三方重跑复现：

| 指标 | 口径 |
|---|---|
| **构建成功率** | `flutter build hap --release --no-tree-shake-icons` 退出码 0 且签名校验通过 |
| **功能完备度** | 「已确认可用 + 已显式降级」/ 功能清单总数，不允许「未知」残留 |
| **人工修复数** | 全流程人工改动行数，目标 0 |

固定项目 commit、固定 SDK 版本、固定签名材料，一条命令重跑全部基准项目。

---

## 断言分布

<details>

<summary>1106 条断言的分布（35 个脚本，0 失败）</summary>


| 脚本 | 条数 |
|---|---|
| `triage_plugins` | 117 |
| `gen_bridge` | 108 |
| `shared/utils` | 99 |
| `audit_adapter_surface` | 89 |

| `benchmark_audit` | 69 |
| `patch_ohos` | 68 |
| `patch_enum_dep` | 48 |
| `build` | 46 |

| `verify_device` | 38 |
| `parse_errors` | 33 |
| `scan_project` | 31 |
| `eval_report` | 30 |
| `e2e_probe` | 28 |
| `patch_adapter_pin` | 28 |
| `acceptance_scorecard` | 24 |
| `run_pipeline` | 23 |
| `doctor` | 22 |
| `capability_map_audit` | 21 |
| `apply_community_override` | 20 |
| `search_ohos_adaptation` | 20 |
| `patch_arkts_api` | 17 |
| `audit_ohos_plugins` | 15 |
| `e2e_app_probe` | 18 |
| `runtime_matrix` | 13 |
| `patch_platform_os_alias` | 12 |
| `apply_adapter_asset` | 11 |
| `patch_platform_gate` | 11 |
| `build_api_index` | 10 |
| `patch_desktop_window` | 9 |
| `patch_abi_mapping` | 7 |
| `run_evals` | 6 |
| `patch_l10n_synthetic` | 5 |
| `patch_material_api_rename` | 4 |
| `patch_optional_init` | 4 |
| `fix_flutter_sdk` | 2 |

| **合计** | **1106** | 以 `selftest_all.mjs` 实跑为唯一事实源 |


</details>
