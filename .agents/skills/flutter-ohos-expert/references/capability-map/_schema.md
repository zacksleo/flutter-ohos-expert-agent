# capability-map 能力族 schema

本目录把「Flutter 侧需要的能力」映射到「鸿蒙 SDK 的模块 / syscap / 符号 / 权限」。
每个 YAML 是一个**能力族文件**，必须能回答四个问题：对应哪个 Flutter 包、落到哪个鸿蒙模块、
证据是什么、还缺什么。

## canonical 六族

设计口径固定为六族，不允许新增第七族；新能力只能挂到已有族下：

| canonical | 覆盖范围 |
|---|---|
| `storage` | 键值持久化、文件选择与用户文件访问 |
| `path` | 应用私有目录、缓存目录、临时目录 |
| `device` | 设备标识、外部应用拉起、系统 Ability 交互 |
| `network` | 网络状态探测、连接变化事件 |
| `media` | 音频 / 视频 / 图像 / 语音合成 |
| `permission` | 运行时权限申请与授权状态查询 |

## 必填字段

| 字段 | 类型 | 约束 |
|---|---|---|
| `schema` | string | 必须是 `flutter-ohos-expert/capability-family@1` |
| `family` | string | 子能力 id，点分小写，如 `storage.preferences`；全目录唯一 |
| `canonical` | string | 必须是上面六族之一 |
| `aliases` | string[] | 历史 slug；全目录唯一，不得与其它族的 `family` 或 alias 重复 |
| `flutter_packages` | string[] | 对应的 pub 包名；全目录唯一 |
| `flutter_need` | string | 这个能力在 Flutter 侧解决什么问题 |
| `ohos` | object[] | 每项必须有 `module`、非空 `syscap`、`note` |
| `evidence` | object | `kind` ∈ `code` / `doc-and-api-index` / `api-index` / `api-index-only`；`detail` 非空 |
| `confidence` | string | `high` / `medium` / `low` |
| `gaps` | string[] | 必须显式写出；没有缺口写空数组，不能省略 |

## 置信度口径

- `high`：至少有一处**适配包源码行号**或真机结果佐证；或文档 + API 索引两处独立证据。
- `medium`：只有 SDK 索引 / 官方声明佐证，未做代码级或真机核对。
- `low`：仅有间接推断，必须在 `gaps` 里写明下一步核实方式。
- **硬约束**：`confidence=high` 不得只靠 `api-index-only` 证据。索引只能证明能力存在，不能证明用法正确。

## 质量指标（由 `capability_map_audit.mjs` 计算）

| 指标 | 含义 | 是否进判定 |
|---|---|---|
| `stats.covered` | 已覆盖的 canonical 族数 | ✅ 必须 6/6 |
| `stats.byConfidence.high` | 高置信度能力族数 | ✅ 不得低于 8 |
| `stats.quality.canonicalWithoutHigh` | 没有高置信度映射的 canonical 族 | ⚠️ 必须显式列出 |
| `stats.quality.highWithThinEvidence` | 高置信度但证据少于 2 条的族 | ⚠️ 告警 |
| `stats.quality.runtimeVerifiedFamilies` | 带完整 `evidence.runtime` 的能力族数 | 只读，用于排下一轮真机验证 |
| `stats.quality.runtimeVerifiedShare` | 真机验证族数 / 全部族数 | 只读，目标持续上升 |
| `stats.quality.gapsTotal` | 全部 `gaps` 条数 | 只读，用于排下一轮核实 |
| `stats.apiIndex.entries` | 参与 SDK 对照的 `ohos[]` 条数 | 传入 `--api-index` 时必为全量 |
| `stats.apiIndex.modules` | 命中 `by-module.json` 的模块数 | ✅ 必须等于 `entries` |
| `stats.apiIndex.syscaps` | 命中 `by-capability.json` 的 syscap 数 | ✅ 必须等于 `entries` |

## 真机证据块（`evidence.runtime`）

真机验证不是一句 `runtime: ok`。可选块一旦出现，必须写全三件套，否则 `capability_map_audit.mjs`
的 CM20 判红：

```yaml
evidence:
  kind: code
  detail:
    - "适配包源码行号与调用链"
  runtime:
    device: "HarmonyOS 7.0.0.115(SP11C00E103R12P2)（API 26）"
    probe: "/absolute/path/to/probe（可复跑）"
    packages: "主包版本 + 适配包版本（release/AOT）"
    observed:
      - "实际输出片段：成功值 / 异常码 / 路径 / 耗时"
```

| 字段 | 约束 |
|---|---|
| `device` | 必填，设备型号 + 系统版本 + API 级别 |
| `probe` | 必填，探针目录绝对路径（验收方可复跑） |
| `observed` | 必填，非空字符串数组，写实际输出而不是结论 |
| `packages` | 可选；写了就必须写明主包与适配包版本 |

`runtimeVerifiedFamilies` 只统计 `observed` 非空的族；`confidence` 仍按证据种类判定，
真机失败（如 vibration 14600101）也可以进 `observed`，但必须同步写进 `gaps`，不得算“已支持”。

## 真实 SDK 对照

结构合法不等于映射正确。`--api-index <dir>` 会读取 `build_api_index.mjs` 的产物并逐条校验：

1. `ohos[].module` 必须存在于 `by-module.json`；
2. `ohos[].syscap` 必须存在于 `by-capability.json`；
3. 该 module 的 `syscap` 数组必须包含声明的 syscap；
4. 若填写 `kit`，必须与 `by-module.json` 的 `kit` 一致。

```bash
node "$SKILL_DIR"/scripts/build_api_index.mjs --sdk "$DEVECO_SDK_HOME" --out /tmp/ohos-api-index
node "$SKILL_DIR"/scripts/capability_map_audit.mjs --api-index /tmp/ohos-api-index
```

## 索引

`_index.md` 必须列出全部 canonical 族与全部能力族文件；新增 / 删除 YAML 时同步更新，
否则 `capability_map_audit.mjs` 判红。
