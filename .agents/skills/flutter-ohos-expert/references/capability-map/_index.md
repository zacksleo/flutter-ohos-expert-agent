# capability-map 索引

共 40 个能力族文件，覆盖 6/6 canonical family；映射 44 个 Flutter 包、48 个 syscap。

## 按 canonical 族

| canonical | 能力族文件 | Flutter 入口包 | 主要 syscap | 置信度 |
|---|---|---|---|---|
| `storage` | `storage-preferences.yaml` / `storage-secure.yaml` / `storage-database.yaml` / `file-picker.yaml` | shared_preferences / flutter_secure_storage / sqflite / file_selector / file_picker | Preferences.Core / CryptoFramework.Cipher / RelationalStore.Core / UserFileService | high / high / high / high |
| `path` | `file-paths.yaml` | path_provider | AbilityRuntime.Core | high |
| `device` | `device-identity.yaml` / `app-launch.yaml` / `device-app-links.yaml` / `device-open-with-system.yaml` / `device-toast.yaml` / `device-screen-brightness.yaml` / `device-battery.yaml` / `device-sensors.yaml` / `device-vibration.yaml` / `device-package-info.yaml` / `device-share.yaml` / `desktop-window.yaml` / `device-geolocation.yaml` / `device-geocoding.yaml` / `device-appgallery-update.yaml` / `device-volume-brightness.yaml` | device_identity_plus / device_info_plus / url_launcher / app_links / open_filex / fluttertoast / screen_brightness / battery_plus / sensors_plus / vibration / package_info_plus / share_plus / window_manager / flutter_acrylic / geolocator / geocoding / upgrade_kit / brightness_volume_ohos | Advertising.OAID / AbilityRuntime.FAModel / AbilityBase / ArkUI.Full / Applications.Settings.Core / PowerManager.BatteryManager.Core / Sensors.Sensor / Sensors.MiscDevice / BundleManager.BundleFramework.Core / Collaboration.SystemShare / Window.SessionManager / WindowManager.WindowManager.Core / Location.Location.Core / Location.Location.Geocoder / AppGalleryService.Distribution.Update / Multimedia.Audio.Volume / FileManagement.File.FileIO / StorageService.SpatialStatistics | high |
| `network` | `network-connectivity.yaml` / `network-wifi-info.yaml` / `network-webview.yaml` / `network-background-download.yaml` | connectivity_plus / network_info_plus / webview_flutter / flutter_downloader | NetManager.Core / WiFi.STA / Web.Webview.Core / Request.FileTransferAgent | high / high / high / high |
| `media` | `text-to-speech.yaml` / `media-video-playback.yaml` / `media-audio-recording.yaml` / `media-audio-session.yaml` / `media-audio-playback.yaml` / `media-camera.yaml` / `media-barcode-scan.yaml` / `media-image-compress.yaml` / `media-image-picker.yaml` / `media-pdf-view.yaml` / `media-gallery-save.yaml` / `media-print.yaml` / `media-audio-streaming.yaml` | flutter_tts / video_player / record / audio_session / just_audio / camerawesome / flutter_barcode_scanner / qr_code_scanner / flutter_image_compress / image_picker / flutter_pdfview / gal / printing / audio_streamer | AI.TextToSpeech / Multimedia.Media.AVPlayer / Multimedia.Media.AVRecorder / Multimedia.Audio.Core / Multimedia.Audio.Device / Multimedia.Audio.Capturer / Multimedia.AVSession.Core / Multimedia.Scan.ScanBarcode / Multimedia.Image.ImagePacker / PhotoAccessHelper.Core / Multimedia.Camera.Core / OfficeService.PDFService.Core / Print.PrintFramework | high / high / high / high / high / high / high / high / high / high / high / high / high |
| `permission` | `permission-acl.yaml` / `permission-biometric.yaml` | permission_handler / local_auth | Security.AccessToken / UserIAM.UserAuth.Core | high / high |

## 置信度与缺口

| 指标 | 当前值 | 口径 |
|---|---|---|
| 能力族文件 | 40 | `*.yaml`，不含 `_index.md` / `_schema.md` |
| canonical 覆盖 | 6/6 | 设计固定六族，不新增第七族 |
| high 置信度 | 40 | 有适配包源码行号，或文档 + API 索引两处独立证据 |
| medium 置信度 | 0 | — |
| 低置信度 | 0 | — |
| 未覆盖 high 的 canonical | 无 | 六族均至少有一个 high |
| 真机运行时验证 | 40/40（100%） | `evidence.runtime` 必须同时有 device / probe / observed |
| 已知缺口 | 120 条 | 见各文件 `gaps`，每条写明下一步核实方式 |
| SDK 索引对照 | 71 条映射 | module / syscap / kit 对照结果由指定 SDK 生成 |

## 复核

```bash
# 结构 + 质量下限（不需要联网或 SDK）
node "$SKILL_DIR"/scripts/capability_map_audit.mjs --self-test
node "$SKILL_DIR"/scripts/capability_map_audit.mjs

# 映射对照（先用本机 SDK 生成索引）
node "$SKILL_DIR"/scripts/build_api_index.mjs --sdk "$DEVECO_SDK_HOME" --out /tmp/ohos-api-index
node "$SKILL_DIR"/scripts/capability_map_audit.mjs --api-index /tmp/ohos-api-index
```

判定线：

- `problems` 必须为空，`stats.covered` 必须为 `6/6`；
- `stats.quality.highConfidenceFamilies` 不得低于 8；
- 每个 `ohos[].module` 必须存在于 `by-module.json`；
- 每个 `ohos[].syscap` 必须存在于 `by-capability.json`，且该 module 的 `syscap` 数组必须包含它；
- 每个 `ohos[].kit` 若填写，必须与 SDK 索引一致；
- `confidence=high` 不得只靠 `api-index` 或 `api-index-only` 证据（CM13）。
