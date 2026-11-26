/*
 * window_manager 0.5.2 的鸿蒙侧实现。
 *
 * 通道契约逐字取自 window_manager 0.5.2 lib/src/window_manager.dart：
 *   MethodChannel('window_manager')；参数是 StandardMessageCodec 的 Map，
 *   setBounds / setMinimumSize 等携带 devicePixelRatio，坐标与尺寸都是**逻辑像素**，
 *   原生侧负责 × dpr 转成窗口像素（与 windows 实现同一约定）。
 *
 * 已实现的调用面（按 Sidekick 实测需要 + 与之配套的窗口基础操作）：
 *   ensureInitialized / getBounds / setBounds / setMinimumSize / setMaximumSize /
 *   setAsFrameless / setTitle / getTitle / show / isVisible / isMaximized / maximize /
 *   unmaximize / isMinimized / minimize / restore / isFullScreen / setFullScreen /
 *   startDragging / setBackgroundColor / setTitleBarStyle
 * 适配层私有方法（bitsdojo_window 的鸿蒙实现复用同一通道，不再注册第二个插件）：
 *   setAlignment / center / maximizeOrRestore
 *
 * 明确不支持（返回 notImplemented，不伪装成功）：hide / focus / blur / 透明度和阴影等
 * Windows/macOS 专属能力。调用方拿到的是可诊断错误，而不是 MissingPluginException。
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
import display from '@ohos.display';
import { BusinessError } from '@kit.BasicServicesKit';

const TAG: string = 'WindowManagerPlugin';
const CHANNEL_NAME: string = 'window_manager';

/** 从 MethodChannel 的 Map 参数里取数值；缺省/非数值返回 null（不猜 0）。 */
function argNumber(args: Object, key: string): number | null {
  if (args === null || args === undefined) {
    return null;
  }
  const map = args as Map<string, Object>;
  const value = map.get(key);
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'number') {
    const n = value as number;
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function argString(args: Object, key: string): string | null {
  if (args === null || args === undefined) {
    return null;
  }
  const map = args as Map<string, Object>;
  const value = map.get(key);
  return typeof value === 'string' ? value as string : null;
}

function argBoolean(args: Object, key: string): boolean | null {
  if (args === null || args === undefined) {
    return null;
  }
  const map = args as Map<string, Object>;
  const value = map.get(key);
  return typeof value === 'boolean' ? value as boolean : null;
}

function hex2(n: number): string {
  const s = Math.max(0, Math.min(255, Math.round(n))).toString(16).toUpperCase();
  return s.length === 1 ? `0${s}` : s;
}

/** WindowManagerPlugin **/
export default class WindowManagerPlugin implements FlutterPlugin, MethodCallHandler, AbilityAware {
  private channel: MethodChannel | null = null;
  private uiContext: common.UIAbilityContext | null = null;
  private win: window.Window | null = null;
  private title: string = '';

  constructor() {
  }

  getUniqueClassName(): string {
    // 必须与 pubspec.yaml 的 flutter.plugin.platforms.ohos.pluginClass 逐字一致
    return 'WindowManagerPlugin';
  }

  onAttachedToAbility(binding: AbilityPluginBinding): void {
    this.uiContext = binding.getAbility().context;
  }

  onDetachedFromAbility(): void {
    this.win = null;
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
    this.win = null;
  }

  private async getWindow(): Promise<window.Window> {
    if (this.win !== null) {
      return this.win;
    }
    if (this.uiContext === null) {
      throw new Error('UIAbilityContext 尚未就绪（onAttachedToAbility 未触发）');
    }
    this.win = await window.getLastWindow(this.uiContext);
    return this.win;
  }

  private static dprOf(args: Object): number {
    const dpr = argNumber(args, 'devicePixelRatio');
    return dpr !== null && dpr > 0 ? dpr : 1;
  }

  /** 读取当前窗口矩形（窗口像素）。 */
  private static rectOf(win: window.Window): window.Rect {
    return win.getWindowProperties().windowRect;
  }

  private async applyBounds(args: Object): Promise<void> {
    const win = await this.getWindow();
    const dpr = WindowManagerPlugin.dprOf(args);
    const width = argNumber(args, 'width');
    const height = argNumber(args, 'height');
    const x = argNumber(args, 'x');
    const y = argNumber(args, 'y');
    if (width !== null && height !== null && width > 0 && height > 0) {
      await win.resize(Math.round(width * dpr), Math.round(height * dpr));
    }
    if (x !== null && y !== null) {
      await win.moveWindowTo(Math.round(x * dpr), Math.round(y * dpr));
    }
  }

  private async applyAlignment(args: Object): Promise<void> {
    const win = await this.getWindow();
    const ax = argNumber(args, 'alignmentX') ?? 0;
    const ay = argNumber(args, 'alignmentY') ?? 0;
    const rect = WindowManagerPlugin.rectOf(win);
    const disp = display.getDefaultDisplaySync();
    const targetX = Math.round((disp.width - rect.width) * (ax + 1) / 2);
    const targetY = Math.round((disp.height - rect.height) * (ay + 1) / 2);
    await win.moveWindowTo(targetX, targetY);
  }

  private async applyLimits(args: Object, isMinimum: boolean): Promise<void> {
    const win = await this.getWindow();
    const dpr = WindowManagerPlugin.dprOf(args);
    const width = argNumber(args, 'width');
    const height = argNumber(args, 'height');
    if (width === null || height === null) {
      throw new Error('setMinimumSize/setMaximumSize 缺少 width/height');
    }
    const w = Math.round(width * dpr);
    const h = Math.round(height * dpr);
    const limits: window.WindowLimits = isMinimum
      ? { minWidth: w, minHeight: h }
      : { maxWidth: w, maxHeight: h };
    await win.setWindowLimits(limits);
  }

  async onMethodCall(call: MethodCall, result: MethodResult): Promise<void> {
    const method: string = call.method;
    const args: Object = call.args as Object;
    try {
      switch (method) {
        case 'ensureInitialized':
          // 只表示"插件可用"。窗口对象在第一次真正操作时获取（此时 UIAbility 已 attach）。
          result.success(true);
          return;
        case 'getBounds': {
          const win = await this.getWindow();
          const dpr = WindowManagerPlugin.dprOf(args);
          const rect = WindowManagerPlugin.rectOf(win);
          const out: Map<string, number> = new Map();
          out.set('x', rect.left / dpr);
          out.set('y', rect.top / dpr);
          out.set('width', rect.width / dpr);
          out.set('height', rect.height / dpr);
          result.success(out);
          return;
        }
        case 'setBounds':
          await this.applyBounds(args);
          result.success(null);
          return;
        case 'setMinimumSize':
          await this.applyLimits(args, true);
          result.success(null);
          return;
        case 'setMaximumSize':
          await this.applyLimits(args, false);
          result.success(null);
          return;
        case 'setAsFrameless': {
          const win = await this.getWindow();
          win.setWindowDecorVisible(false);
          result.success(null);
          return;
        }
        case 'setTitleBarStyle': {
          const win = await this.getWindow();
          const style = argString(args, 'titleBarStyle');
          win.setWindowDecorVisible(style !== 'hidden');
          result.success(null);
          return;
        }
        case 'setTitle': {
          const win = await this.getWindow();
          const title = argString(args, 'title') ?? '';
          await win.setWindowTitle(title);
          this.title = title;
          result.success(null);
          return;
        }
        case 'getTitle':
          result.success(this.title);
          return;
        case 'show': {
          const win = await this.getWindow();
          await win.show();
          result.success(null);
          return;
        }
        case 'isVisible':
          result.success(true);
          return;
        case 'isMaximized': {
          const win = await this.getWindow();
          result.success(win.getWindowStatus() === window.WindowStatusType.MAXIMIZE);
          return;
        }
        case 'maximize': {
          const win = await this.getWindow();
          await win.maximize();
          result.success(null);
          return;
        }
        case 'unmaximize':
        case 'restore': {
          const win = await this.getWindow();
          await win.restore();
          result.success(null);
          return;
        }
        case 'isMinimized': {
          const win = await this.getWindow();
          result.success(win.getWindowStatus() === window.WindowStatusType.MINIMIZE);
          return;
        }
        case 'minimize': {
          const win = await this.getWindow();
          await win.minimize();
          result.success(null);
          return;
        }
        case 'isFullScreen': {
          const win = await this.getWindow();
          result.success(win.getWindowProperties().isFullScreen);
          return;
        }
        case 'setFullScreen': {
          const win = await this.getWindow();
          const flag = argBoolean(args, 'isFullScreen') ?? false;
          await win.setFullScreen(flag);
          result.success(null);
          return;
        }
        case 'startDragging': {
          const win = await this.getWindow();
          await win.startMoving();
          result.success(null);
          return;
        }
        case 'setBackgroundColor': {
          const win = await this.getWindow();
          const a = argNumber(args, 'backgroundColorA') ?? 255;
          const r = argNumber(args, 'backgroundColorR') ?? 0;
          const g = argNumber(args, 'backgroundColorG') ?? 0;
          const b = argNumber(args, 'backgroundColorB') ?? 0;
          win.setWindowBackgroundColor(`#${hex2(a)}${hex2(r)}${hex2(g)}${hex2(b)}`);
          result.success(null);
          return;
        }
        case 'setAlignment':
          await this.applyAlignment(args);
          result.success(null);
          return;
        case 'center': {
          const win = await this.getWindow();
          const rect = WindowManagerPlugin.rectOf(win);
          const disp = display.getDefaultDisplaySync();
          await win.moveWindowTo(
            Math.round((disp.width - rect.width) / 2),
            Math.round((disp.height - rect.height) / 2),
          );
          result.success(null);
          return;
        }
        case 'maximizeOrRestore': {
          const win = await this.getWindow();
          if (win.getWindowStatus() === window.WindowStatusType.MAXIMIZE) {
            await win.restore();
          } else {
            await win.maximize();
          }
          result.success(null);
          return;
        }
        default:
          result.notImplemented();
          return;
      }
    } catch (e) {
      const err = e as BusinessError;
      const message = err.message ?? String(e);
      Log.e(TAG, `${method} failed: code=${err.code} message=${message}`);
      result.error('WM_FAILED', `${method} failed: ${message}`, null);
    }
  }
}
