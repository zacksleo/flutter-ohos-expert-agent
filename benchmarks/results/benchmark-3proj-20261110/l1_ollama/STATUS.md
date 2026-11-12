# l1_ollama · 基准评测现状

> 本目录的产物有**两个日期**，不要混看。旧的一份已移入 `stale-20261110/` 保留为反面证据。

## 一、两轮的区别

| | 旧（2026-11-10） | 新（2026-11-11/12） | 差异原因 |
|---|---|---|---|
| 产物位置 | 本目录（已移入 `stale-20261110/`） | 本目录 | — |
| triage 包数 | 34 | **138** | 首轮 `pub get` 未把包落到 pub cache，源码目录全部定位不到 |
| triage 未判定 | **30**（coverage 11.8%） | **0**（coverage 100%） | 同上 |
| Gate2 | **closed** | **open** | — |
| doctor 项数 | 25 | **26** | 新增 `env.tool.devecocli` |
| doctor fail | **1**（`star.invalid_sdk_hash` 内部崩溃） | **0** | 修了 `walk` 未导入的缺陷（P-64） |
| 三指标 | 无法计算（未走完链） | compile=true / 完备度 100% / 人工修复 0 | — |

**首轮 34 包 / 30 未判定不是"工具链判不出来"，是"源码还没落地"。**
包在 pub cache 里之后重跑，138 个依赖全部有了结论。这个区别很重要 ——
否则会把"环境没准备好"记成"能力不足"，那是给工具链乱记过。

## 二、当前有效结果（以本目录根下文件为准）

### 阶段 1 · doctor（Gate 1）
```
total=26 pass=20 warn=5 fail=0 skip=1  gateOpen=true
```
5 个 warn 都不是阻塞项，逐条说明：
- `env.sdk.priority` —— SDK 通过 PATH 反推命中，属正常降级。
- `env.vars.deveco_home` —— 未设 `DEVECO_HOME`；本 Skill 不属 DevEcoRequiredSkills，不阻塞。
- `env.device.targets` —— **无在线设备**（当前复跑环境下 `hdc list targets` 返回 `[Empty]`）。
- `star.invalid_sdk_hash` —— 预计触发 Invalid SDK hash，S4 必须带 `--no-tree-shake-icons`。
- `star.dual_dart_sdk` —— `dart-sdk-ohos` 是 AOT 运行时子集，无 version/revision，与 host 无法比对。

### 阶段 2 · scan + triage（Gate 2）
```
total=138  T0=7  T1=83  T2=5  T3=5  T-NA=4  T-PLAT=34
unresolved=0  coverage=1.0  runtimeErrors=[]  gate.open=true
```
- **T1 = 83**（纯 Dart，可直接用）占 60%，说明这个工程量主要在 Dart 侧，鸿蒙化负担不重。
- **T-PLAT = 34**（平台实现包）单独计数，不混进 T0–T3 —— 它们不是"要不要适配"的对象，是"被谁依赖"的对象。
- `runtimeErrors=[]`：整轮没有单包崩溃降级。

### 阶段 3 · 构建（Gate 3/Q1）
```
total=8 pass=8 fail=0  gate.open=true
hap: build/ohos/hap/entry-default-signed.hap（29,746,922 bytes，已签名）
```

### 阶段 4 · 设备验证（Gate 4）
```
total=12 pass=10 fail=0 skip=2  gateOpen=true
V2←V2b 替代（p12 无法导出公钥，改用证书侧 SPKI 比对）
```
装机成功、冷启不崩溃（pid=12926）。

### 三指标（`eval_report.mjs` 复算）
| 指标 | 值 | 依据 |
|---|---|---|
| 构建成功率 | **通过** | 五步全链走完（C1–C5 全 ok） |
| 功能完备度 | **100.0%（15/15）** | `features.json` + V6/V7/V10 |
| 人工修复数 | **0 处** | 无手改 |
| 结论 | **accept** | 无 blocker |

## 三、这次复跑的两个限制（必须写明，不许省略）

1. **设备当前不在线**。`verification-report.json` 是 2026-11-10 的实测结果，
   当时 `hdc list targets` 能列出 `127.0.0.1:5555`。2026-11-12 复跑时返回 `[Empty]`，
   所以设备段**本轮没有重新验证**，沿用的是历史产物。这不影响已有结论的有效性，
   但意味着"能不能复现"这一条要等设备回来才能确认。
2. **`doctor.json` 是 2026-11-12 重跑的**（为反映 `walk` 修复后的状态），
   其余文件是 2026-11-10/11 的。混用不同时间的产物时，请按上表口径分别引用。

## 四、复现命令

见 `eval-report.json` 的 `reproduce` 数组（10 条，按阶段顺序）。
注意顺序不能乱：`triage` 需要 `project-graph`，`gen_bridge` 需要 `triage`。

```bash
# 最小复现（前三阶段，不需要设备）
node scripts/doctor.mjs          --project benchmarks/_cache/l1_ollama
node scripts/scan_project.mjs    --project benchmarks/_cache/l1_ollama
node scripts/triage_plugins.mjs  --project benchmarks/_cache/l1_ollama
```