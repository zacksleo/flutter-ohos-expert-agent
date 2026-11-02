# 环境矩阵与已验证组合

> **动手前读这一份。** 阶段 1（`doctor.mjs`）的判据出处就是本文。
> 最后核实日期：2026-11-01。

---

## 1. 本机已验证组合（可直接用）

| 项 | 值 | 核实方式 |
|---|---|---|
| 平台 | macOS arm64 | `uname -m` |
| Flutter | oh-flutter 分叉 3.47.x | `flutter --version` |
| DevEco Studio | 内置于 `/Applications/DevEco-Studio.app` | `ls` |
| SDK 根 | `/Applications/DevEco-Studio.app/Contents/sdk` | `resolveSdkRoot()` 命中层级：PATH 反推 |
| SDK 版本 | `26.0.0(26)` / HarmonyOS 26.0.0 | 读 `sdk/default/sdk-pkg.json` 的 `platformVersion` |
| 模拟器 | arm64 / API 26 | 实测可运行 Flutter 应用 |
| Node | ≥ 22（脚本用 `node:` 前缀 import 与顶层 await） | `node --version` |

**这一行是 Gate 1 的判定基准**：`doctor.mjs` 的 5 项 ★ 判据全部以本表为目标。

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
| 3.47.x | 3.13 | 本机在用 |
| 3.47.9-ohos | — | fvm 可装（tag） |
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
node scripts/doctor.mjs --project . | node -e "const j=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(j.summary, j.checks.filter(c=>c.status!=='pass').map(c=>c.id+':'+c.detail))"

# SDK 版本原文
cat "$(flutter config --list 2>/dev/null | grep ohos-sdk | sed 's/.*: //')/default/sdk-pkg.json"

# 设备
hdc list targets

# 底座自检（含超时行为回归）
node scripts/shared/utils.mjs --self-test
```