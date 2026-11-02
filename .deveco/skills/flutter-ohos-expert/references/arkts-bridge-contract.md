# ArkTS 桥接契约（源码级）

> 本文件是 `scripts/gen_bridge.mjs` 生成模板的**唯一依据**。
> 每条契约都注明出处文件与行号；改模板前先回来核对这里，改这里必须先回源码核对。
>
> **不接受"文档这么写"作为依据。** 下文所有结论均来自解包 `flutter_embedding_debug.har`
> 后的实际源码，或 flutter_tools 的 Dart 源码。文档写法已在至少 3 处与源码不符。

## 0. 怎么自己复核

```bash
# 1) 找 har
HAR=~/fvm/versions/<版本>/bin/cache/artifacts/engine/ohos-arm64/flutter_embedding_debug.har

# 2) har 是 tar.gz，不是 zip（file 一下就知道；直接 unzip 会静默得到空目录）
cd /tmp && mkdir harx && cd harx && tar -xzf "$HAR"

# 3) 关键文件
package/index.ets                                              # 导出的确切名字
package/src/main/ets/embedding/engine/plugins/FlutterPlugin.ets # FlutterPlugin 接口
package/src/main/ets/plugin/common/MethodChannel.ets            # MethodCallHandler / MethodResult
package/src/main/ets/plugin/common/MethodCall.ets               # argument()
package/src/main/ets/plugin/common/EventChannel.ets             # StreamHandler / EventSink
package/src/main/ets/embedding/engine/plugins/ability/AbilityAware.ets
```

> **踩坑提示**：`.har` 是 gzip 压缩的 tar，`unzip` 会报错或产出空目录且**不报失败**。
> 第一次排查时因此误判"har 里没有 .ets 文件"。用 `file` 先确认类型。

---

## 1. `FlutterPlugin` —— 插件主接口

出处：`src/main/ets/embedding/engine/plugins/FlutterPlugin.ets`

```ts
export interface FlutterPlugin {
  getUniqueClassName(): string
  onAttachedToEngine(binding: FlutterPluginBinding): void;
  onDetachedFromEngine(binding: FlutterPluginBinding): void;
}
```

| 契约点 | 必须 | 常见错误 | 后果 |
|---|---|---|---|
| 三个方法全实现 | 是 | 只写 `onAttachedToEngine` | 编译期就报"未实现接口" |
| `getUniqueClassName()` 返回值 | **等于** pubspec 的 `pluginClass` | 写成模块名 / 带包名全路径 | 编译通过，运行期注册表按名找不到类 |
| 类名与 `pluginClass` | 建议一致 | 不一致但方法返回值对 | 可运行，但人读代码时对不上，排查成本高 |

**`FlutterPluginBinding` 提供什么**（同文件）：

```ts
getApplicationContext(): common.Context
getFlutterEngine(): FlutterEngine
getBinaryMessenger(): BinaryMessenger   // ← 建 Channel 用它
getFlutterAssets(): FlutterAssets
getTextureRegistry(): TextureRegistry
getPlatformViewRegistry(): PlatformViewRegistry
```

> `binding` 在 `onDetachedFromEngine` 返回后**立即失效**。不许缓存 binding 本身、
> 也不许在 detach 之后再用它的 messenger。缓存 `this.channel` 是可以的（Channel 自己持有 messenger）。

---

## 2. `MethodChannel` / `MethodCallHandler` / `MethodResult`

出处：`src/main/ets/plugin/common/MethodChannel.ets`

```ts
export interface MethodCallHandler {
  onMethodCall(call: MethodCall, result: MethodResult): void;     // :113
}

export interface MethodResult {
  success: (result: Any) => void;
  error: (errorCode: string, errorMessage: string, errorDetails: Any) => void;
  notImplemented: () => void;
}

export default class MethodChannel {
  constructor(messenger: BinaryMessenger, name: string, codec: MethodCodec = StandardMethodCodec.INSTANCE)  // :54
  invokeMethod(method: string, args: Any, callback?: MethodResult): void
  setMethodCallHandler(handler: MethodCallHandler | null): void   // :93
}
```

| 契约点 | 必须 | 常见错误 | 后果 |
|---|---|---|---|
| 注册 | `channel.setMethodCallHandler(this)` | `.bind(this)` 包装 / 传箭头函数 | 编译通过，`getUniqueClassName` 在 handler 上失效 |
| 签名 | `onMethodCall(call, result): void` | 写成 `async onMethodCall(...): Promise<any>` | 编译失败（接口不匹配） |
| 返回值 | 无返回值 | `return result.success(...)` | 编译告警，且语义混乱 |
| 解绑 | `setMethodCallHandler(null)` | 忘记置 null | 引擎重建后旧 handler 仍挂在 messenger 上；热重载后同一方法被处理两次 |
| 每个分支都回一次 result | 是 | 某分支既没 success 也没 error | Dart 侧 Future **永不 complete**，表现为"调用卡死"，比抛错更难查 |

> **`onMethodCall` 不能是 async。** 接口签名是 `void`。需要 `await` 时必须用
> `void (async () => { ... })().catch(...)` 包裹 —— 生成器 `renderBody()` 已自动处理。
> 直接给方法加 `async` 会让类不再满足 `MethodCallHandler`，编译错误指向生成文件而非根因。

---

## 3. `MethodCall.argument()` —— 未文档化的崩溃源

出处：`src/main/ets/plugin/common/MethodCall.ets`

```ts
argument(key: string): Any {
  if (this.args == null) {
    return null;
  } else if (this.args instanceof Map) {
    return (this.args as Map<Any, Any>).get(key);
  } else if (ToolUtils.isObj(this.args)) {
    return this.args[key];
  } else {
    throw new Error("ClassCastException");     // ← :56
  }
}
```

| 契约点 | 说明 |
|---|---|
| 只接受 `Map` 或普通 Object | 传 Array / 基础类型会抛 `Error("ClassCastException")` |
| Dart 侧传数组时 | `invokeMethod('x', [1,2,3])` → ArkTS 侧 `args` 是数组 → `argument(key)` 直接抛 |
| 正确姿势 | 要么传 Map（Dart 侧 `{'k': v}`），要么用 `call.args` 自己按类型处理 |
| `hasArgument(key)` | 同一套类型限制，空 args 返回 false 而不是抛 |

> 这是**未写进任何公开文档**的行为。真机表现为一次莫名的 ArkTS 异常，
> 而栈顶指向 `MethodCall.ets` 而不是插件代码。

---

## 4. `EventChannel` / `StreamHandler` / `EventSink`

出处：`src/main/ets/plugin/common/EventChannel.ets`

```ts
export default class EventChannel {
  constructor(messenger: BinaryMessenger, name: string, codec?: MethodCodec, taskQueue?: TaskQueue)
  setStreamHandler(handler: StreamHandler): void
}

export interface StreamHandler {
  onListen(args: Any, events: EventSink): void;
  onCancel(args: Any): void;
}

export interface EventSink {
  success(event: Any): void;
  error(errorCode: string, errorMessage: string, errorDetails: Any): void;
  endOfStream(): void;
}
```

| 契约点 | 必须 | 常见错误 | 后果 |
|---|---|---|---|
| 用 `EventChannel` | 是 | 拿 `MethodChannel` 顶 | 编译通过，`receiveBroadcastStream()` 收不到任何事件 |
| `onCancel` 必须停掉数据源 | 是 | 只写 `onListen` | Ability 销毁后回调仍触发 → 泄漏 + 崩溃 |
| 热重启 | `onListen` 可能被连续调用 | 不处理重复 listen | 上一次的监听器没注销，事件翻倍。`IncomingStreamRequestHandler` 会自动先调一次 `onCancel(null)`，但你的 `onCancel` 必须能容忍 `args=null` |
| 结束流 | `endOfStream()` | 用 `success(null)` 当结束 | Dart 侧 `null` 会被当正常事件，流不结束 |

---

## 5. `AbilityAware` —— 需要 UIAbility 的插件才实现

出处：`src/main/ets/embedding/engine/plugins/ability/AbilityAware.ets`

```ts
export default interface AbilityAware {
  onAttachedToAbility(binding: AbilityPluginBinding): void;
  onDetachedFromAbility(): void;
}
```

`AbilityPluginBinding`（同目录 `AbilityPluginBinding.ets`）：

```ts
getAbility(): UIAbility;
addOnNewWantListener(listener) / removeOnNewWantListener(listener)
addOnWindowFocusChangedListener(listener) / removeOnWindowFocusChangedListener(listener)
addOnSaveStateListener(listener) / removeOnSaveStateListener(listener)
```

| 契约点 | 必须 | 常见错误 | 后果 |
|---|---|---|---|
| 两个方法都写 | 是 | 只写 attach | detach 后仍持有失效 context，切后台再回来首次调用必崩 |
| context 来源 | `binding.getAbility().context` | 直接用 `getContext(this)` | 可能拿到 `ApplicationContext`，部分 Kit（camera）只接受 `UIAbilityContext` |
| 生命周期假设 | **允许**从不 attach | 假设一定 attach | Flutter 也可用于后台场景，此时没有 UIAbility。所有用到 context 的分支都必须判空 |

> 生成器统一走私有方法 `getUiContext()`：优先 `this.abilityContext`，退化到 `getContext(this)`，
> 两者皆空返回 `null`，调用方必须判空。这不是啰嗦，是因为"没有 Ability 时也能被调用"是契约明说的。

---

## 6. 导出名单 —— 从哪个包导入什么

出处：`package/index.ets`（embedding har 根）

```ts
export * from './src/main/ets/embedding/engine/plugins/FlutterPlugin';        // FlutterPlugin, FlutterPluginBinding
export * from './src/main/ets/plugin/common/MethodChannel';                   // MethodChannel, MethodCallHandler, MethodResult
export { default as MethodCall } from './src/main/ets/plugin/common/MethodCall';
export { default as EventChannel, StreamHandler, EventSink } from './src/main/ets/plugin/common/EventChannel';
export { default as AbilityAware } from './src/main/ets/embedding/engine/plugins/ability/AbilityAware';
export * from './src/main/ets/embedding/engine/plugins/ability/AbilityPluginBinding';
export { default as Any } from './src/main/ets/plugin/common/Any';
export { default as Log } from './src/main/ets/util/Log';
```

**一个包名记死**：`@ohos/flutter_ohos`

| 写法 | 结果 |
|---|---|
| `import { FlutterPlugin } from '@ohos/flutter_ohos'` | ✅ |
| `import { FlutterPlugin } from '@hw/flutter-bridge'` | ❌ 该包**不存在**，编译报"找不到模块" |

---

## 7. 插件注册 —— 三类文件必须同时对

这是最容易出"编译通过、运行 MissingPluginException"的地方。**三处缺一不可**：

### ① `pubspec.yaml`

```yaml
flutter:
  plugin:
    platforms:
      ohos:
        package: com.example.custom_plugin
        pluginClass: CustomPlugin
```

**没有这一段，flutter 工具不会把这个包当鸿蒙插件**，
`GeneratedPluginRegistrant.ets` 里就不会有它 —— 代码写好了也不会被注册。

判据来源：`platform_plugins.dart:795 class OhosPlugin`，`kConfigKey = 'ohos'`。

### ② `ohos/` 模块产物

```
ohos/
  index.ets                 # export default <PluginClass>
  oh-package.json5          # name 建议 = 包名，main = index.ets
  hvigorfile.ts             # harTasks，不是 hapTasks
  build-profile.json5       # apiType=stageMode
  src/main/module.json5     # type: "har"
  src/main/ets/components/plugin/<PluginClass>.ets
```

逐字取自 `flutter_tools/templates/plugin/ohos.tmpl/`。**不要自造骨架**，会与 SDK 版本漂移。

### ③ `GeneratedPluginRegistrant.ets`（由工具生成，不要手写）

出处：`flutter_plugins.dart:645 _arktsPluginRegistryTemplate`，写入函数 `:1054 _writeOhosPluginRegistrant`。

目标路径（`project.dart:1297`）：
`<项目>/ohos/<主模块>/src/main/ets/plugins/GeneratedPluginRegistrant.ets`

生成内容形态：

```ts
import { FlutterEngine, Log } from '@ohos/flutter_ohos';
import CustomPlugin from 'custom_plugin';        // ← import 的是 oh-package 的 name

export class GeneratedPluginRegistrant {
  static registerWith(flutterEngine: FlutterEngine) {
    try {
      flutterEngine.getPlugins()?.add(new CustomPlugin());
    } catch (e) { Log.e(TAG, "...", e); }
  }
}
```

**注意 `import CustomPlugin from 'custom_plugin'` 这一行**：模块名来自 `oh-package.json5` 的
`name`，不是目录名。所以 `renderOhPackage()` 里的 `name` 必须与 pubspec 包名一致
（`toArktsModuleName()` 做了非法字符替换，因为 npm 风格包名不许有 `-` 之外的符号）。

---

## 8. 一口（har）归集 —— 别自己写

出处：`flutter_tools/lib/src/ohos/ohos_plugins_manager.dart`

| 函数 | 行 | 干什么 |
|---|---|---|
| `checkOhosPluginsDependencies` | 24 | 把 `@ohos/flutter_ohos` 与每个插件 har 的 `file:` 依赖写进 `<主模块>/oh-package.json5` |
| `addPluginsModules` | 84 | 把插件模块加进工程级 `build-profile.json5` 的 `modules` |
| `addFlutterModuleAndPluginsOverrides` | 187 | 把 flutter_module 与插件 har 写进工程级 `oh-package.json5` 的 `overrides` |

**脚本只校验、不实现**。三件事必须校验（错了表现为"编不出来但说不清为什么"）：

1. `ohos/har/` 下 `flutter.har` + `<插件名>.har` 齐全，且 **debug / release 引擎未混用**
2. 工程级 `oh-package.json5` 的 `overrides` 里**没有残留绝对路径**
   （`useAbsolutePathOfHar=true` 只该在 module 模式下出现，见 `settings` 键 `useAbsolutePathOfHar`）
3. 工程级 `build-profile.json5` 的 `modules` **无重复项**

---

## 9. 生成器与本文的对应关系

`scripts/gen_bridge.mjs` 里每个模板函数都对应上文某节，改模板时按此表回溯：

| 生成函数 | 依据章节 | Gate 3 检查项 |
|---|---|---|
| `renderPlugin()` — 类骨架 | §1 §2 §3 §4 §5 | C1–C5 |
| `renderPlugin()` — L2 TODO 标记 | §语义映射（`SKILL.md` 阶段 3） | C6 |
| `renderPlugin()` — L3 缺口抛错 | §2 每条分支都要回 result | C8 |
| `renderIndexEts()` | §7 ② | — |
| `renderOhPackage()` | §7 ② + §7 ③ 模块名一致性 | — |
| `renderHvigorfile()` | §7 ②（`harTasks`） | — |
| `renderBuildProfile()` | §7 ②（`stageMode`） | — |
| `renderModuleJson5()` | §7 ②（`type: "har"`） | — |
| `patchPubspec()` | §7 ① | — |
| `checkArktsSyntax()` | — | C9 |

---

## 10. 已知未覆盖

诚实列出，避免被当成"已经全支持"：

- **PlatformView**（`PlatformViewFactory` / `PlatformViewRegistry`）的桥接未生成。需要 ArkUI 侧
  自绘容器，语义与 Android 的 `PlatformView` 差异较大，暂按 L3 处理。
- **Pigeon 生成代码**未做专门识别：当前按普通 `BasicMessageChannel` 处理，通道名能提取，
  但 Pigeon 的消息编解码契约（自定义 codec）未跟进。
- **FFI**（`dart:ffi` / `.so`）不在桥接生成范围：它不走 Channel，需要单独编译
  `ohos-arm64` 的 so 并打进 har，属于构建配置问题，不是语义映射问题。
- **`ohos-3.22` 以下版本**的 embedding har 导出名单可能不同，本文件结论基于 `oh-3.47.5-release`。
  换版本必须重跑第 0 节的复核命令。