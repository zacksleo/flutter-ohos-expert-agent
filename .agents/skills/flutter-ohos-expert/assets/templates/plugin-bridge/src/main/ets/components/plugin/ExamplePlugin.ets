/*
 * 本文件由 flutter-ohos-expert/scripts/gen_bridge.mjs 生成。
 * 源包：example_plugin
 * 生成依据：native-surface.json（3a 提取）+ api-index（3b 映射）+ ArkTS 契约（源码级）
 * 手改会在下次生成时被覆盖；确需手改，请改锚表后重跑，或把该文件移出生成范围。
 */

import {
  AbilityAware,
  AbilityPluginBinding,
  Any,
  EventChannel,
  EventSink,
  FlutterPlugin,
  FlutterPluginBinding,
  MethodCall,
  MethodCallHandler,
  MethodChannel,
  MethodResult,
  StreamHandler,
} from '@ohos/flutter_ohos';
import { common } from '@kit.AbilityKit';

/** ExamplePlugin — 鸿蒙侧桥接实现 */
export default class ExamplePlugin implements FlutterPlugin, MethodCallHandler, AbilityAware, StreamHandler {
  private ch_example_plugin_a72eba51: MethodChannel | null = null;
  private ch_example_plugin_events_182ab27b: EventChannel | null = null;
  private abilityContext: common.UIAbilityContext | null = null;

  getUniqueClassName(): string {
    // ★ 必须与 pubspec.yaml 的 flutter.plugin.platforms.ohos.pluginClass 逐字一致，
    //   否则 GeneratedPluginRegistrant 里 new 出来的类与注册表登记的名字对不上。
    return 'ExamplePlugin';
  }

  /**
   * 取上下文。优先用 onAttachedToAbility 拿到的 UIAbilityContext；
   * 退化时才用 getContext(this) —— 部分 Kit（如 camera）只接受 UIAbilityContext。
   * Ability 未 attach 时返回 null，调用方必须判空，不要假设一定有值。
   */
  private getUiContext(): common.UIAbilityContext | null {
    if (this.abilityContext != null) {
      return this.abilityContext;
    }
    const ctx = getContext(this) as common.UIAbilityContext;
    return ctx ?? null;
  }

  onAttachedToEngine(binding: FlutterPluginBinding): void {
    this.ch_example_plugin_a72eba51 = new MethodChannel(binding.getBinaryMessenger(), 'example/plugin');
    this.ch_example_plugin_a72eba51.setMethodCallHandler(this);
    this.ch_example_plugin_events_182ab27b = new EventChannel(binding.getBinaryMessenger(), 'example/plugin/events');
    this.ch_example_plugin_events_182ab27b.setStreamHandler(this);
  }

  onDetachedFromEngine(binding: FlutterPluginBinding): void {
    if (this.ch_example_plugin_a72eba51 != null) {
      // ★ 必须解绑。不置 null 的话引擎重建后旧 handler 仍挂在 messenger 上，
      //   表现是"热重载后同一方法被处理两次"。
      this.ch_example_plugin_a72eba51.setMethodCallHandler(null);
      this.ch_example_plugin_a72eba51 = null;
    }
    if (this.ch_example_plugin_events_182ab27b != null) {
      this.ch_example_plugin_events_182ab27b.setStreamHandler(null);
      this.ch_example_plugin_events_182ab27b = null;
    }
  }

  onAttachedToAbility(binding: AbilityPluginBinding): void {
    this.abilityContext = binding.getAbility().context as common.UIAbilityContext;
  }

  onDetachedFromAbility(): void {
    // ★ 两个方向都要写。只写 attach 不写 detach，会在 Ability 销毁后持有失效上下文，
    //   表现为切后台再回来首次调用必崩。
    this.abilityContext = null;
  }

  onMethodCall(call: MethodCall, result: MethodResult): void {
    // ★ 参数取值纪律：call.argument(key) 只接受 Map / 普通 Object。
    //   传其他类型会抛 ClassCastException（MethodCall.ets:56，未文档化）。
    if (call.method === 'getPlatformVersion') {
      // L3 无映射：鸿蒙侧未找到对应能力（capability=getPlatformVersion）。
      // 这里**故意**抛可诊断错误而不是 return notImplemented()：
      // notImplemented 在 Dart 侧表现为 MissingPluginException，无法带能力名；
      // 抛 UnimplementedError 能把"哪个能力没迁"直接带到业务层。
      result.error('UnimplementedError', 'capability not migrated: getPlatformVersion', { capability: 'getPlatformVersion', method: 'getPlatformVersion' });
    } else {
      result.notImplemented();
    }
  }

  // ── EventChannel / StreamHandler ──────────────────────────
  // ★ 必须是 StreamHandler，不能拿 MethodChannel 顶：Dart 侧 receiveBroadcastStream()
  //   走的是 "listen"/"cancel" 方法名 + EventSink 回传，MethodChannel 收不到后续事件。
  onListen(args: Any, events: EventSink): void {
    // 事件源注册放这里（sensor.on / geoLocationManager.on / ...）
    // TODO(bridge): 事件源尚未接线 —— Dart 侧已订阅 example/plugin/events，鸿蒙侧未注册任何数据源。
    events.error('UnimplementedError', 'event stream not wired: example/plugin/events', { capability: 'example/plugin/events' });
  }

  onCancel(args: Any): void {
    // ★ 必须 off 掉 onListen 里注册的所有监听，否则 Ability 销毁后回调仍触发 → 泄漏 + 崩溃。
    // TODO(bridge): 在此处调用与 onListen 配对的 off()/stop()。
  }
}
