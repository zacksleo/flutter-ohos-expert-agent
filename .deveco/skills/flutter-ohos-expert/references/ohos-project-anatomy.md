# ohos/ 工程解剖

> **改 `ohos/` 之前读这一份。** 路径与职责取自 `fp_compare9`（2026-11-10，API 26 模拟器，
> release hap 22480KB，S1–S7 全绿）的实际工程树，不是从模板推测的。
> 每个文件写清「谁生成 / 必改点 / 判错后果」。

## 一、目录分层

```
ohos/
├── AppScope/                      应用级（bundleName、图标、应用名）
├── build-profile.json5            应用级构建配置 ★ 签名与 SDK 版本在这里
├── oh-package.json5               工程级 ohpm 依赖（根）
├── hvigor/                        hvigor 自身的配置
├── har/                           ★ Flutter 引擎 har 归集目录
├── entry/                        唯一的 HAP 模块
│   ├── build-profile.json5        模块级构建配置
│   ├── oh-package.json5           ★ 插件 har 依赖在这里，不在根
│   └── src/main/
│       ├── module.json5           ★ abilities / 权限 / deviceTypes
│       ├── ets/
│       │   ├── entryability/EntryAbility.ets
│       │   ├── pages/Index.ets
│       │   └── plugins/GeneratedPluginRegistrant.ets   ★ Flutter 工具生成，勿手改
│       └── resources/
│           ├── base/element/string.json      ★ 权限 reason 的多语言字符串
│           ├── zh_CN/element/string.json
│           ├── en_US/element/string.json
│           ├── base/profile/main_pages.json
│           └── rawfile/flutter_assets/      Dart 产物、字体、shader、NOTICES
└── oh_modules/ node_modules/ .hvigor/       构建产物，不入库
```

**最容易搞错的一处**：插件依赖写进 `entry/oh-package.json5`，不是根 `oh-package.json5`。
实测 `fp_compare9` 的根 `oh-package.json5` 的 `dependencies` 是 `{}`，三个插件全在 entry 侧。
写错位置的表现是 hvigor 解析不到插件模块，`GeneratedPluginRegistrant.ets` 里的 import 直接报红。

## 二、逐文件职责与必改点

| 文件 | 职责 | 必改点 | 判错后果 |
|---|---|---|---|
| `AppScope/app.json5` | `bundleName`（实测 `com.example.demo_app`）、`versionCode`、`icon`、`label` | 首次迁移时定 bundleName；之后不要改，改了签名 profile 要重签 | bundleName 与签名 profile 不匹配 → 安装失败 |
| `build-profile.json5` | `app.signingConfigs`、`app.products[].compatibleSdkVersion / targetSdkVersion / runtimeOS`、`app.modules` | ① `compatibleSdkVersion` **必须从 SDK 的 `sdk-pkg.json` 读，不可猜**；实测取值 `26.0.0`。② `signingConfigs` 的 `certpath`/`profile`/`storeFile`/口令是**本机生成值，绝不入库**。③ `modules` 数组按 name 去重，重复跑脚手架极易产生重复条目 | 版本写错 → hvigor `00303083`；签名缺 → `sign-no-profile`；模块重复 → `hvigor-module-dup` |
| `oh-package.json5`（根） | 工程级 ohpm 依赖与 `devDependencies`（实测只有 `@ohos/hypium 1.0.6`） | 通常无需改 | 把插件 har 写到这里 → entry 侧仍解析不到 |
| `entry/oh-package.json5` | 模块级依赖：各插件的 `file:` har / 目录引用、`@ohos/flutter_ohos` | 每个 ohos 插件一条；flutter 引擎 har 用 `"@ohos/flutter_ohos": "file:../har/flutter.har"` 形态 | 缺 `@ohos/flutter_ohos` → `har-missing`；缺插件 har → 编译期找不到模块 |
| `entry/src/main/module.json5` | `abilities`（`EntryAbility` 的 `srcEntry`、`exported`、`skills`）、`deviceTypes`、`requestPermissions` | **权限必须写进这里才被授予**，包括 `system_grant` 类（P-19）。`user_grant` 权限还要带 `reason` 与 `usedScene`，且 `reason` 指向的字符串要在 base / zh_CN / en_US 三份 `string.json` 里都存在 | 权限漏写 → OAID 恒 `null` 却全程不报错（P-36）、API 静默挂起（P-20）；三语言缺一 → 资源引用编译错 |
| `.../ets/plugins/GeneratedPluginRegistrant.ets` | Flutter 工具按 `.flutter-plugins-dependencies` 生成，逐个 `flutterEngine.getPlugins()?.add(new XxxPlugin())` | **不要手改**。要改的是插件侧的 pubspec `platforms.ohos` 声明与注册类导出 | 手改会被下次 `pub get` 覆盖；漏注册 → 运行时 `MissingPluginException` |
| `.../ets/entryability/EntryAbility.ets` | 创建 `FlutterEngine`、挂载 `FlutterView`、调 `GeneratedPluginRegistrant.registerWith()` | 迁移脚手架生成后一般不动 | 漏调 `registerWith` → 所有插件都 `MissingPluginException` |
| `.../resources/*/element/string.json` | 权限 reason 与界面文案 | 与 `module.json5` 里 `$string:xxx_permission_reason` 逐字对齐，三语言齐备 | 缺一份 → 该语言环境下资源解析失败 |
| `har/flutter.har` | Flutter 引擎 embedding har（实测 7.4MB） | 由 `flutter pub get` 归集，不要手工下载/替换。**校验用 `tar -tzf`，不要用 `unzip`**（它是 gzip tar，unzip 会静默产出空目录） | har 为空 → `har-corrupt` |
| `.../resources/rawfile/flutter_assets/` | Dart AOT 产物、`AssetManifest.bin`、字体、shader、`NOTICES.Z` | 由构建写入，不手改 | 缺 `AssetManifest.bin` → 运行时资源加载失败 |

## 三、两条跨文件契约

**① 插件注册链三处缺一不可**（缺任一都表现为"编译过但 run 起来没反应"）：

1. 插件 `pubspec.yaml` 有 `flutter.plugin.platforms.ohos`（`package` + `pluginClass`，或 `dartPluginClass`）；
2. 插件 `ohos/index.ets` 导出该 Plugin 类，且 `entry/oh-package.json5` 依赖了它；
3. `GeneratedPluginRegistrant.ets` 里出现对应的 `new XxxPlugin()`。

`dartPluginClass` 型插件（如 `url_launcher_harmonyos`）在 ArkTS 侧同样要有实现，
Dart 注册与 ArkTS 注册是两条独立的链，不能只看一边。

**② 隐式依赖不算可用**：ArkTS 源码里 `import '@ohos/flutter_ohos'` 但插件自己的
`oh-package.json5` 没声明该依赖时，靠工程级 `oh_modules` 透传能编译过（P-27），
换个工程结构就会断。`build.mjs` S2b 对这种情况给 note 而不拉闸门，但迁移到新工程前必须补声明。

## 四、复核方式

```bash
# 看实际注册了哪些插件
cat ohos/entry/src/main/ets/plugins/GeneratedPluginRegistrant.ets
# 看 Flutter 工具记录的 ohos 插件元数据
python3 -c "import json;d=json.load(open('.flutter-plugins-dependencies'));print(d['plugins']['ohos'])"
# 看 har 是不是完整的 gzip tar
tar -tzf ohos/har/flutter.har >/dev/null && echo OK
```

三处对不上就先别往下走 —— 大多数"编译通过但真机功能不可用"都卡在这一层。
