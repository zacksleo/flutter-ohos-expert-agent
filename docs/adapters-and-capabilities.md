# 适配资产与能力映射

> 本文承接原 README 的适配资产与 capability-map 内容；入口与使用方法见 [../README.md](../README.md)。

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
