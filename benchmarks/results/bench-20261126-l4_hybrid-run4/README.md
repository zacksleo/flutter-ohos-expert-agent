# l4_hybrid 最终验收证据（canonical）

> 本目录是 `l4_hybrid` 的**唯一权威证据**，计入基准集分母。其余同名轮次（`bench-20261126-l4_hybrid`、
> `-run2`、`-run3`）全部标 superseded，只作过程留痕，不作为验收依据。

## 结论

| 指标 | 结果 |
|---|---|
| 五步全链（pub get → build → 签名 → install → 冷启） | **通过** |
| 功能完备度 | **100.0%（3/3）**：F01 渲染 / F02 计数 / F03 MethodChannel 双向通 |
| 人工修复 | **0 处**（scoped-repo，`manualFiles=[]`） |
| `conclusion` | **accept**（`buildGate` / `deviceGate` / `completeChain` 全 true） |

## 这台 fixture 验证了什么

- Flutter **module** 工程的 `.ohos/` 宿主（`resolveOhosPlatformDir` → `kind=module`）被正确识别并按 module 形态构建。
- `EntryAbility.ets` 继承 `FlutterAbility`，生命周期正常。
- `MethodChannel('ohos.expert/l4_hybrid')` 双向通：ArkTS 侧返回 `arkts-l4-host`，Dart 侧断言命中。

## 边界（不要夸大）

当前 `.ohos/entry` 以 `file:../flutter_module` 引用源码，**不等价于独立宿主消费预构建 `.har`**。
真正的 HAR host（`oh-package.json5` 引 `flutter_module.har` + embedding/abi HAR）尚未做，
release HAR 因本地引擎只带 debug artifact 也还缺 `flutter_embedding_release.har`。

## 复核

```bash
node .agents/skills/flutter-ohos-expert/scripts/eval_report.mjs --self-test
node .agents/skills/flutter-ohos-expert/scripts/eval_report.mjs \
  --dir benchmarks/results/bench-20261126-l4_hybrid-run4/l4_hybrid \
  --project benchmarks/_cache/l4_hybrid/module
```
