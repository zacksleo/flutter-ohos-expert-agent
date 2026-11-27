# 已发布鸿蒙适配仓库

本页登记经 `flutter-ohos-expert` 适配并推送到 `atomgit.com/zacksleo` 的 18 个三方库仓库。
每个仓库 = 对应版本的上游完整源码 + 鸿蒙适配补丁，根目录 `OHOS-ADAPTER.md` 记录原仓库 URL、适配摘要、验证证据与逐文件 sha256。

**验证口径**：`真机` 指 API 26 HarmonyOS/OpenHarmony 设备实测；`模拟器` 指 API 26 模拟器实测；`上游 SIG` 指沿用上游 OpenHarmony SIG 的多版本验证记录、本仓库未复测；`未验证` 不得计入任何验收指标。

## 第一批：适配资产还原（11）

| 仓库 | 版本 | 原仓库 | 验证 |
|---|---|---|---|
| [window_manager](https://atomgit.com/zacksleo/window_manager) | 0.5.2 | <https://github.com/leanflutter/window_manager> | 真机 API 26 |
| [flutter_acrylic](https://atomgit.com/zacksleo/flutter_acrylic) | 1.1.4 | <https://github.com/alexmercerind/flutter_acrylic> | 真机 API 26 |
| [speech_to_text](https://atomgit.com/zacksleo/speech_to_text) | 7.5.0 | <https://github.com/csdcorp/speech_to_text> | 真机 API 26 |
| [flutter_install_referrer](https://atomgit.com/zacksleo/flutter_install_referrer) | 2.1.1 | <https://github.com/all-win-solutions/flutter-install-referrer> | 真机 API 26 |
| [flutter_secure_storage_ohos](https://atomgit.com/zacksleo/flutter_secure_storage_ohos) | 1.0.0 | <https://gitee.com/openharmony-sig/fluttertpc_flutter_secure_storage> | 真机 API 26 |
| [flutter_timezone_ohos](https://atomgit.com/zacksleo/flutter_timezone_ohos) | 1.0.0 | <https://gitee.com/openharmony-sig/fluttertpc_flutter_native_timezone> | 未验证（仅静态修复通道名） |
| [geocoding_ohos](https://atomgit.com/zacksleo/geocoding_ohos) | 1.0.0 | <https://gitee.com/openharmony-sig/fluttertpc_geocoding> | 真机 API 26 |
| [open_filex](https://atomgit.com/zacksleo/open_filex) | 4.7.0 | <https://github.com/javaherisaber/open_file> | 真机 API 26 |
| [open_filex_ohos](https://atomgit.com/zacksleo/open_filex_ohos) | 4.7.0 | <https://gitcode.com/openharmony-sig/fluttertpc_open_filex> | 真机 API 26 |
| [permission_handler_ohos](https://atomgit.com/zacksleo/permission_handler_ohos) | 0.0.8 | <https://github.com/harmonycandies/permission_handler_ohos> | 真机 API 26 |
| [printing_ohos](https://atomgit.com/zacksleo/printing_ohos) | 1.0.1 | <https://gitee.com/openharmony-sig/fluttertpc_printing> | 真机 API 26 |

## 第二批：本地适配分支发布（6）

| 仓库 | 版本 | 原仓库 | 验证 |
|---|---|---|---|
| [audioplayers](https://atomgit.com/zacksleo/audioplayers) | 6.8.1（ohos 包 5.3.0） | <https://github.com/bluefireteam/audioplayers> | 模拟器 API 26 |
| [biometric_storage](https://atomgit.com/zacksleo/biometric_storage) | 5.0.1 | <https://github.com/authpass/biometric_storage> | 真机 API 26 |
| [flutter_appauth](https://atomgit.com/zacksleo/flutter_appauth) | 12.1.0 | <https://github.com/MaikuB/flutter_appauth> | 真机 API 26 |
| [flutter_keychain](https://atomgit.com/zacksleo/flutter_keychain) | 2.3.0 | <https://github.com/jeroentrappers/flutter_keychain> | 上游 SIG 多版本 |
| [smart_auth](https://atomgit.com/zacksleo/smart_auth) | 3.2.0 | <https://github.com/Tkko/flutter_smart_auth> | 真机 API 26（能力受限） |
| [sound_mode](https://atomgit.com/zacksleo/sound_mode) | 3.1.1 | <https://github.com/TryingOutSomething/sound_mode> | 模拟器 API 26 |

## 第三批：第二轮 100 插件补位（1）

| 仓库 | 版本 | 原仓库 | 验证 |
|---|---|---|---|
| [keep_screen_on](https://atomgit.com/zacksleo/keep_screen_on) | 7.0.0 | <https://github.com/craftsoft-dev/flutter_keep_screen_on> | 真机 API 26（`isOn → turnOn → turnOff` 闭环） |

> 第二轮矩阵中该项原为 `FAIL（未鸿蒙化）`。补位实现走 `AbilityAware` 取 `UIAbilityContext`，再 `window.setWindowKeepScreenOn()` 并回读 `WindowProperties.isKeepScreenOn`；证据见仓库 `docs/verification-20261127.log`。

## 复算

对任一仓库执行：

```bash
git ls-remote git@atomgit.com:zacksleo/<repo>.git
```

再核对根目录 `OHOS-ADAPTER.md` 的「验证」与「逐文件哈希」两节。哈希只覆盖鸿蒙相关文件，上游源码保持对应版本原样。
