# ohos-app 基线

本目录由 `scripts/export_templates.mjs` 从 `scripts/patch_ohos.mjs` 的内联 `TEMPLATES`
渲染生成，**禁止手改**；改了会在下次 `--check` 时报漂移。

| 目录 | compatibleSdkVersion | 验证状态 |
|---|---|---|
| `api26/` | `26.0.0` | 内联模板渲染基线；本轮 E2E 的实际构建走 `flutter create` 骨架，**未直接构建本基线** |
| `api20/` | `6.0.0(20)` | 同一模板渲染的基线，**未做构建验证** |

运行时生成 `ohos/` 仍使用 `patch_ohos.mjs` 的内联模板；本目录只做对照与补丁基线。

```bash
node scripts/export_templates.mjs --write
node scripts/export_templates.mjs --check
```
