# 环境矩阵与已验证组合

> **动手前读这一份。** 阶段 1（`doctor.mjs`）的判据出处就是本文。
> 最后核实日期：2026-12-04。

---

## 1. 已验证宿主组合

### Windows x64（2026-12-01，当前）

| 项 | 值 | 核实方式 |
|---|---|---|
| 平台 | Windows 11 26H2 x64 | `flutter doctor -v` |
| Flutter | **CPF-Flutter `3.44.9+ohos-1.0.0` / Dart 3.12.2（当前最高已装 CPF stable）** | `flutter --version`；FVM source=`fvm:cpf/...`；git remote 指向 CPF-Flutter |
| DevEco Studio | `D:\Program Files\Huawei\DevEco Studio` | `resolveTool()` / `flutter doctor -v` |
| SDK 根 | `D:\Program Files\Huawei\DevEco Studio\sdk` | `resolveSdkRoot()` 命中层级：PATH 反推 |
| SDK 版本 | API 26 | `flutter doctor -v` 报 `available api versions has [26:default]` |
| 构建 | 最小工程 `flutter create --platforms ohos`（含 pub get）→ `analyze` → `test` → debug/release `build hap --no-codesign` 全通过 | 产物 `build/ohos/hap/entry-default-unsigned.hap` |
| 设备 | HUAWEI Mate 60 Pro，HarmonyOS 7.0.0.111 / API 26 | signed HAP 安装、force-stop 后冷启、按钮计数 0→9 均通过 |
| Node | v24.14.1（要求 ≥ 22） | `node --version` |

> CPF `3.50.0+ohos-0.0.1-pre` 在 Windows 上可通过 `flutter --version` 与
> `flutter precache --ohos`，但最小工程构建会因 CPF `flutter_packages` 的 git checkout
> 触发 `Filename too long`。因此默认选择 CPF `3.44.9+ohos-1.0.0`，不得把 pre 当作稳定默认。

### Linux x64 / WSL2（2026-12-04，本次新增）

| 项 | 值 | 核实方式 |
|---|---|---|
| 平台 | WSL2 `Ubuntu 26.04.1 LTS` x64（kernel `6.18.58.1-microsoft-standard-WSL2`） | `flutter devices --machine` |
| Flutter | oh-flutter `3.50.0+ohos-1.4.1` / Dart `3.14.0`（engine `371f772…`） | `flutter --version`、`bin/cache/flutter.version.json` |
| SDK 根 | `~/command-line-tools/sdk`（DevEco Command Line Tools 解压布局） | `default/sdk-pkg.json`：`platformVersion=26.0.1`、`apiVersion=26` |
| SDK 版本 | HarmonyOS `26.0.1` / API 26 | `sdk-pkg.json` |
| 工具链 | ohpm `26.0.1.220`、hvigorw `6.26.22`、hdc `3.2.0f`、Node `v26.13.1` | 各自 `-v` |
| 构建 | 最小工程 `flutter create --platforms ohos` → debug `build hap --no-codesign`（约 10s）、release（约 21s，24.5MB）均成功；`build.mjs --no-codesign` 全流程 **9/9 pass**、Gate4(build) 开 | 产物 `build/ohos/hap/entry-default-unsigned.hap` |
| AOT | release HAP 的 `libs/arm64-v8a/libapp.so` = ELF **aarch64**（macOS arm64 的 x86-64 问题在 Linux x64 不复现） | `file`；`build.mjs` S4 evidence `arm64-v8a/app.so=aarch64（匹配）` |
| 设备 | **无官方 Linux 模拟器**：`flutter devices --machine` 只报 linux desktop（`emulator:false`），`hdc list targets` = `[Empty]` | 真机验证必须外接设备 |
| 形态判定 | `classifyHost('linux','x64') = cross-build` | `utils --self-test` U41；`doctor` D18 |

> **Linux 只确认 x64 交叉构建**：Linux arm64 未验证，仍判 `unsupported`。
> 「能构建」与「能运行」是两条并列证据：本机无设备，故只到 Gate4(build)，**不得写成全流程通过**。

> ★ **WSL 特有的 PATH 遮蔽**：`flutter build hap` 不经过本 Skill 的 `resolveTool`，
> 它按 PATH 直接 spawn `hvigorw`。WSL 的 PATH 常先命中
> `/mnt/<drive>/.../DevEco Studio/tools/hvigor/bin/hvigorw`（实测 6.26.8），
> 对 command-line-tools 的 26.0.1 SDK 报 `hvigor 00303312`。
> `build.mjs` / `e2e_app_probe.mjs` 会为 flutter 子进程前置 `<TOOL_HOME>/bin`；
> `doctor` 的 `env.tool.path_shadow` 会显式报出这一点（详见 P-297）。
> 手工执行时把 `export PATH="$HOME/command-line-tools/bin:$PATH"` 写进 shell 配置。

### macOS arm64（2026-11-01，历史基线）

| 项 | 值 | 核实方式 |
|---|---|---|
| 平台 | macOS arm64 | `uname -m` |
| Flutter | oh-flutter 分叉 3.47.x | `flutter --version` |
| DevEco Studio | 内置于 `/Applications/DevEco-Studio.app` | `ls` |
| SDK 根 | `/Applications/DevEco-Studio.app/Contents/sdk` | `resolveSdkRoot()` 命中层级：PATH 反推 |
| SDK 版本 | `26.0.0(26)` / HarmonyOS 26.0.0 | 读 `sdk/default/sdk-pkg.json` 的 `platformVersion` |
| 模拟器 | arm64 / API 26 | 实测可运行 Flutter 应用 |
| Node | ≥ 22（脚本用 `node:` 前缀 import 与顶层 await） | `node --version` |

**Gate 1 的判定以实际 `doctor.json` 为准**：不同宿主可以有不同 Flutter/Dart 组合，但必须把
版本、来源、候选排序理由和构建证据写进报告；不得把历史 macOS 数据套到 Windows。

---

## 2. SDK 路径解析的四层优先级（★ 最易出错的地方）

`resolveSdkRoot()` 按这个顺序找，**并且必须报告实际命中了哪一层**：

| 序 | 来源 | 正确值 | 常见错误 |
|---|---|---|---|
| 1 | `flutter config --ohos-sdk` | `$TOOL_HOME/sdk` | 填深一层成 `.../sdk/default` |
| 2 | `OHOS_HOME` | `$TOOL_HOME/sdk` | 同上 |
| 3 | `OHOS_SDK_HOME` | `$TOOL_HOME/sdk` | 同上 |
| 4 | PATH 反推（`hvigorw` 上溯） | 自动 | — |

### 为什么必须报告"命中哪一层"

官方脚本只查环境变量**是否设置**，不查**哪一层生效**。

于是最典型的故障场景是：用户设了 `OHOS_SDK_HOME`，但 `flutter config --ohos-sdk` 里有一个更早、更旧的值把它覆盖了。
表现是"我明明设了环境变量，还是报 `No Hmos SDK found`"——**报错本身完全指不出原因**。

所以 `resolveSdkRoot()` 返回 `{ resolved, hitLayer, layers, evidence }`：

- `resolved` — 最终用到的路径
- `hitLayer` — 命中的是哪一层（人话描述，如 `"PATH 反推（hvigorw 上溯）"`）
- `layers` — 所有候选及被覆盖原因（诊断用）
- `evidence` — 可直接贴进报告的字符串

> ★ **字段名易错提醒（真实事故）**：是 `resolved` / `hitLayer`，**不是** `root` / `level`。
> `patch_ohos.mjs` 第一版写成 `sdk.root`，结果 `sdkEvidence` 恒为 `null`、
> `compatibleSdkVersion` 读不到、闸门误报。`doctor.mjs` 一直是对的，只有一处写错。

### 填深一层的自动纠正

`resolveSdkRoot()` 会识别 `.../sdk/default` / `.../sdk/openharmony` / `.../sdk/hms` 这类
多填了一层的值，自动纠正并在 `layers[].note` 里记下。**纠正要留痕**，不能静默改。

---

## 3. `compatibleSdkVersion` 不可猜（★ 硬约束）

这个字段的格式是 `"26.0.0(26)"`——**版本号 + 括号里 API level**。

实测三种猜法的结果：

| 猜法 | 结果 |
|---|---|
| `"18"` | `compatibleSdkVersion 18 cannot be lower than 24` |
| `"26.0.0"` | `00303083` |
| 从 `sdk-pkg.json` 读原文 | **通过** |

**正确做法是读，不是试**：

```bash
cat <SDK>/default/sdk-pkg.json | node -e "
  const j = JSON.parse(require('fs').readFileSync(0,'utf8'));
  const v = j.value?.data ?? j.value ?? j;
  console.log(v.platformVersion, '|', v.version);
"
```

- `platformVersion` → `compatibleSdkVersion` 与 `targetSdkVersion`
- `version` → **带构建号，不可直接用**

`readSdkPkgVersions()` 已封装这个逻辑（注意 `value.data ?? value` 的兼容取值）。

---

## 4. 版本对应关系

| Flutter 分叉版本 | Dart SDK | 备注 |
|---|---|---|
| CPF `3.44.9+ohos-1.0.0` | 3.12.2 | **Windows 默认候选**：analyze/test/build hap 通过 |
| CPF `3.50.0+ohos-0.0.1-pre` | 3.14.0 | 可探测、可 precache；Windows 最小工程构建被长路径阻断，不默认 |
| oh-flutter `3.50.0+ohos-1.3.2` | 3.14.0 | 历史 API 26 真机验证组合 |
| 3.47.x | 3.13 | 旧工程兼容候选 |
| 3.22 以下 | — | **不支持**（`arkts-bridge-contract.md` §10 列的已知未覆盖） |

> **fvm 装 oh-flutter 的坑（E1）**：`fvm install ohos/3.47.9-ohos-1.0.0` 可能装不上，
> 因为 fvm 的 fork 版本标识绑在分支名上，而 tag 不在分支列表里。
> 绕过：手动 `git clone --depth 1 --branch <tag>` 到 `~/fvm/versions/<别名>/`。

> **`pub get` 建议装"Flutter 3.47.6"但装不了（E4）**：它提示的是**上游官方**版本号，
> 不是 ohos 分叉的版本。按 `dartSdkVersion` 对照后换满足约束的 ohos 分叉版本。

---

## 5. 模拟器与设备

| 约束 | 说明 | 出处 |
|---|---|---|
| ohos-3.22+ **必须 ARM 模拟器** | X86 模拟器不可用 | 设计文档实测 |
| 本机模拟器 | arm64 / API 26 | `hdc list targets` |
| X86 上闪退的绕过 | 删 FAB，或经 `buildinfo.json5` 关 `enable_impeller` | 实测 |
| 改 `deviceTypes` 后必须卸载重装 | 加 `tablet` 支持时，不重装不生效 | 实测 |
| Linux x64 无官方模拟器 | 只能交叉构建 HAP，设备验证需外接真机/第三方设备 | `flutter devices --machine` 无 ohos 设备；`hdc list targets` 为 `[Empty]` |

### hdc 的位置

`$SDK/<api>/toolchains/hdc`，通常**不在 PATH** 里。
`resolveTool('hdc')` 会按 SDK 根去找；找不到时给出明确提示，不会静默返回 null 让后续步骤报怪错。

---

## 6. 工具链自身缺陷（不是环境配置问题，不要去"修"）

### R8 · `--no-tree-shake-icons` 必须带

**现象**：release 构建抛 `Invalid SDK hash`。

**根因**：oh-flutter 的 `aot_ohos_asset_bundle` 用 **host `dart-sdk`** 去校验 **`dart-sdk-ohos`** 的构建产物，
两个 SDK 的 build id 天然不匹配。

**这是工具链自身的 SDK 管理问题**，与业务代码、与签名都无关，且在加入自动签名之前就已存在。

**处理**：`build.mjs` 的 S4 **默认带 `--no-tree-shake-icons`**。
不带这个参数，10 个项目会 100% 判失败——把它写进构建口径不是"降低标准"，
而是排除一个与迁移适配能力无关的工具链缺陷。

### E5 · hap 路径随 flavor 变化

| 平台 | 路径 |
|---|---|
| macOS | `entry/build/{flavor}/outputs/{flavor}/entry-{flavor}-signed.hap` |
| Windows | `entry/build/default/outputs/default/entry-default-*.hap` |
| 未配签名 | 期待 `unsigned.hap` |

所以 `build.mjs` 的 S5 **按目录扫** `.hap`，不写死路径。

---

## 7. 环境类报错的归因原则

**凡是环境问题的报错，不要改项目文件。**

| 现象 | 归因 | 正确动作 |
|---|---|---|
| `ohpm` 拉不到包（ETIMEDOUT / ENOTFOUND） | 网络/registry | 检查 `ohpm config`；离线环境预装 `oh_modules` |
| `No Hmos SDK found` | SDK 路径 | 按 §2 查命中层级 |
| `Invalid SDK hash` | 工具链缺陷 R8 | 带 `--no-tree-shake-icons` |
| `Error while initializing the Dart VM` | 引擎产物源 / cache 污染 | 设 `FLUTTER_STORAGE_BASE_URL` → 删 `bin/cache` → `flutter clean` |
| 装不上但签名看起来正常 | SPKI 不配套 | 见 `verification-protocol.md` §2.4 |

把这些改到项目文件里，会让项目带着一个"为了绕过环境问题"的畸形配置继续往下走，
后面所有项目都得继承它。**环境问题就在环境层解决。**

---

## 8. 快速自检命令

```bash
# SDK 路径与命中层级
node "$SKILL_DIR"/scripts/doctor.mjs --project . | node -e "const j=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(j.summary, j.checks.filter(c=>c.status!=='pass').map(c=>c.id+':'+c.detail))"

# SDK 版本原文
cat "$(flutter config --list 2>/dev/null | grep ohos-sdk | sed 's/.*: //')/default/sdk-pkg.json"

# 设备
hdc list targets

# 底座自检（含超时行为回归）
node "$SKILL_DIR"/scripts/shared/utils.mjs --self-test
```

---

## 9. 从零准备环境（本 Skill 不会替你装）

**先把边界说清楚**：`doctor.mjs` 是只读体检。它**不会**下载安装任何 SDK，**不会**改写
`~/.zshrc` / `~/.bash_profile` / `~/.profile`，也**不会**替你决定装哪个版本。
唯一能自动补装的是 `devecocli`（一个独立的 npm 全局包），而且必须显式跑 `--fix`：

```bash
node "$SKILL_DIR"/scripts/doctor.mjs --project .          # 只读体检
node "$SKILL_DIR"/scripts/doctor.mjs --project . --fix    # 只补 devecocli，装完复验
```

为什么不做成全自动：SDK 是 GB 级、需要 GUI 与许可确认、路径因机器而异；自动写 shell 配置属于越界。
`--fix` 的三条硬规则（探测只读 / 安装显式 / 绝不 sudo）见 `SKILL.md` 第三节末。
缺环境时 `doctor` 会给出 `nextActions` 指回本节，Gate 1 关闭，不会带着残缺环境往下走。

### 9.1 三套组件各是什么、从哪来

| 组件 | 获取渠道 | 装完必须核实 |
|---|---|---|
| 鸿蒙版 Flutter SDK（ohos 分叉） | 通过官方渠道取得 ohos 分叉；建议用 fvm 管理多版本。**仓库源必须是 HTTPS** —— SSH 形式会让 `flutter_tools` 依赖解析失败 | `flutter --version` 含 ohos 标识；`bin/cache/flutter.version.json` 的 `frameworkVersion` / `dartSdkVersion` 是权威来源（不看分支名/目录名）；`.fvmrc` 指定的版本必须真实存在 |
| HarmonyOS / OpenHarmony SDK | DevEco Studio 的 SDK 管理器安装；SDK 根取 `$TOOL_HOME/sdk`，**不是** `.../sdk/default` | 根下有 `default/openharmony` 或 `default/hms`；`compatibleSdkVersion` 只能从 `sdk-pkg.json`（旧版读 `ets/oh-uni-package.json`）读出来，**不许猜** |
| 工具链 | DevEco Studio 附带 `ohpm` / `hvigorw` / `hdc`；JDK ≥17；Node ≥22；`devecocli` 是独立 npm 全局包 | `ohpm -v`、`hvigorw -v` 可执行；`hdc list targets` 能列设备；`devecocli` 缺失不阻塞构建，只影响签名/装机/分发 |

### 9.1.1 装完 Flutter SDK 立刻 precache（否则 `flutter.har` 不存在）

`flutter.har` **不在 SDK 仓库里**，由 `flutter precache --ohos` 或首次 `flutter build hap` 下载。
从零装完 SDK 后先跑这一步，否则新工程的 `patch_ohos` 会报 `har.action="unresolved"`：

```bash
"$FLUTTER/bin/flutter" precache --ohos
find "$FLUTTER/bin/cache/artifacts/engine" -name flutter.har | wc -l   # 实测 8s → 6
```

Gate3 已不再因为缺 har 而关闭（P-73），但 `build.mjs` 的 S2 仍会拦；先 precache 最省事。

> ⚠️ 同一台机器上常有多个 Flutter SDK，它们**并不等价**。用 Dart 3.9 的 SDK 去解要求
> Dart 3.13 的工程，会直接 version solving failed，而报错看起来像依赖拉不到。
> 选取按「正式版 > 预发布 / HTTPS > SSH / `.fvmrc` 指定 > 其他」打分，候选与理由全部写进 evidence。

### 9.2 环境变量（两套变量名，别混）

`resolveSdkRoot()` 解析 SDK 根时按这个顺序，且会报告**实际命中哪一层**：

| 序 | 来源 | 正确值 |
|---|---|---|
| 1 | `flutter config --ohos-sdk` | `$TOOL_HOME/sdk`（**优先级最高，会覆盖下面的环境变量**） |
| 2 | `OHOS_HOME` | `$TOOL_HOME/sdk` |
| 3 | `OHOS_SDK_HOME` | `$TOOL_HOME/sdk` |
| 4 | PATH 反推（`hvigorw` 上溯） | 自动 |
| 5 | 平台默认候选位置 | 自动，逐个核实含可用分量 |

另有**两个独立检查项**用的变量名：`env.sdk.level` 读 `DEVECO_SDK_HOME` / `HOS_SDK_HOME`，
检查的是「有没有把路径填深一层」（`.../sdk/default` 是错的）。正确值同为 `$TOOL_HOME/sdk`。
`DEVECO_HOME` 指向 DevEco Studio 安装根，IDE 侧部分功能需要，本 Skill 不把它设为阻塞项。

还需进 `PATH`：`flutter`、`node`、`ohpm`、`hvigorw`、`hdc`、`devecocli`。

> ★ **WSL 顺序要求**：`<TOOL_HOME>/bin`（原生 command-line-tools）必须排在 Windows 互操作路径
> （`/mnt/<drive>/...DevEco Studio/tools/...`）之前。`flutter build hap` 按 PATH 取 `hvigorw`，
> 排在后面会命中 Windows 版 6.26.8 并报 `00303312`（P-297）。`doctor` 的 `env.tool.path_shadow` 专门查这一条。
国内网络可设 `FLUTTER_STORAGE_BASE_URL` 与 `PUB_HOSTED_URL` 指向镜像源。

阶段 2 分型的生态候选检索会**复用 `PUB_HOSTED_URL`**（同一个 `/api/packages/<name>` 接口）：
真机实测 pub.dev 单次约 2.8s、镜像约 0.16s；l3_proxypin 有 30 个原生插件 × 4 个候选名，
串行探测直接撞上 240s 的阶段超时。需要单独指向另一个检索源时设 `FOH_PUB_API_BASE`
（优先级高于 `PUB_HOSTED_URL`），候选探测并发度可用 `FOH_PUB_PROBE_CONCURRENCY` 调整
（缺省 8，上限 16）。检索源会写进 `triage.json` 各条目的 `ecosystem.pubApiBase`，验收时可复核。

### 9.3 装完怎么验

```bash
export SKILL_DIR="$(cd /path/to/flutter-ohos-expert && pwd)"
node "$SKILL_DIR"/scripts/doctor.mjs --project . --json-only
```

判据（缺一不可）：

- 输出是**单个合法 JSON**，含 `gate` 与 `checks`；
- `gate.open === true`；`summary.criticalFailed` 与 `summary.criticalSkipped` 都为空；
- `env.sdk.priority` 报告了实际命中层级。靠「PATH 反推」命中的机器当下能跑，但换机器/换 shell 会失效 —— 应显式设置 `HOS_SDK_HOME` 或 `flutter config --ohos-sdk`；
- `flutter precache --ohos` 已执行，`bin/cache/artifacts/engine` 下至少 1 个 `flutter.har`（新装 SDK 首次必须做，见 §9.1.1）。

**Gate 1 = 空工程也能 `flutter build hap` 并装机冷启。** 这道闸门不过，不要进阶段 2。
环境类报错一律在环境层解决，不要往工程文件里塞绕过的配置（见 §7）。
