# plugin-bridge 基线

本目录由 `scripts/export_templates.mjs` 调用 `scripts/gen_bridge.mjs` 的纯渲染函数生成，
fixture 固定为：

- 一条 MethodChannel：`example/plugin`；
- 一条 EventChannel：`example/plugin/events`；
- `needsAbility: true`（覆盖 `AbilityAware`）；
- 空映射（覆盖全 L3 时可诊断的 `UnimplementedError` 空实现）。

生成的类同时实现 `FlutterPlugin`、`MethodCallHandler`、`AbilityAware`、`StreamHandler`。
它是**契约基线**，不是可直接发布的插件；真实生成会按 native-surface 与 api-index 填充映射。

运行时生成仍由 `gen_bridge.mjs` 完成；本目录只做对照。
