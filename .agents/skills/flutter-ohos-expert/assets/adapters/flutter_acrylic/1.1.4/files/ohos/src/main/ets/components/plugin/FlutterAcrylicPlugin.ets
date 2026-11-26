/*
 * flutter_acrylic 1.1.4 的鸿蒙侧实现。
 *
 * 通道契约逐字取自 flutter_acrylic 1.1.4 lib/window.dart：
 *   MethodChannel('com.alexmercerind/flutter_acrylic')
 *   Initialize / SetEffect / HideWindowControls / ShowWindowControls /
 *   EnterFullscreen / ExitFullscreen
 *
 * 能力边界（不伪装）：
 *   · Initialize 必须成功 —— Sidekick 等应用在 runApp 前 await 它，缺失即整页白屏。
 *   · SetEffect（Mica/Acrylic/Aero）在 HarmonyOS 上没有对应系统能力，按**显式 no-op**
 *     处理并记录；视觉差异不应被误报成崩溃。
 *   · Hide/ShowWindowControls：鸿蒙桌面窗口的装饰由 setWindowDecorVisible 控制，
 *     这里只做成功应答，避免窗口按钮逻辑阻塞启动。
 *   · Enter/ExitFullscreen：调用 @ohos.window 的真实全屏能力。
 */
import {
  FlutterPlugin,
  FlutterPluginBinding,
  MethodCall,
  MethodCallHandler,
  MethodChannel,
  MethodResult,
} from '@ohos/flutter_ohos';
import Log from '@ohos/flutter_ohos/src/main/ets/util/Log';
import AbilityAware from '@ohos/flutter_ohos/src/main/ets/embedding/engine/plugins/ability/AbilityAware';
import {
  AbilityPluginBinding,
} from '@ohos/flutter_ohos/src/main/ets/embedding/engine/plugins/ability/AbilityPluginBinding';
import common from '@ohos.app.ability.common';
import window from '@ohos.window';
import { BusinessError } from '@kit.BasicServicesKit';

const TAG: string = 'FlutterAcrylicPlugin';
const CHANNEL_NAME: string = 'com.alexmercerind/flutter_acrylic';

export default class FlutterAcrylicPlugin implements FlutterPlugin, MethodCallHandler, AbilityAware {
  private channel: MethodChannel | null = null;
  private uiContext: common.UIAbilityContext | null = null;

  constructor() {
  }

  getUniqueClassName(): string {
    return 'FlutterAcrylicPlugin';
  }

  onAttachedToAbility(binding: AbilityPluginBinding): void {
    this.uiContext = binding.getAbility().context;
  }

  onDetachedFromAbility(): void {
    this.uiContext = null;
  }

  onAttachedToEngine(binding: FlutterPluginBinding): void {
    this.channel = new MethodChannel(binding.getBinaryMessenger(), CHANNEL_NAME);
    this.channel.setMethodCallHandler(this);
  }

  onDetachedFromEngine(binding: FlutterPluginBinding): void {
    if (this.channel !== null) {
      this.channel.setMethodCallHandler(null);
      this.channel = null;
    }
  }

  private async setFullScreen(flag: boolean): Promise<void> {
    if (this.uiContext === null) {
      throw new Error('UIAbilityContext 尚未就绪（onAttachedToAbility 未触发）');
    }
    const win = await window.getLastWindow(this.uiContext);
    await win.setFullScreen(flag);
  }

  async onMethodCall(call: MethodCall, result: MethodResult): Promise<void> {
    try {
      switch (call.method) {
        case 'Initialize':
        case 'SetEffect':
        case 'HideWindowControls':
        case 'ShowWindowControls':
          // 显式 no-op：鸿蒙无 Mica/Acrylic 对应能力；初始化必须成功否则应用起不来。
          result.success(null);
          return;
        case 'EnterFullscreen':
          await this.setFullScreen(true);
          result.success(null);
          return;
        case 'ExitFullscreen':
          await this.setFullScreen(false);
          result.success(null);
          return;
        default:
          result.notImplemented();
          return;
      }
    } catch (e) {
      const err = e as BusinessError;
      const message = err.message ?? String(e);
      Log.e(TAG, `${call.method} failed: code=${err.code} message=${message}`);
      result.error('ACRYLIC_FAILED', `${call.method} failed: ${message}`, null);
    }
  }
}
