/*
 * speech_to_text 的鸿蒙侧实现（最小可用面）。
 *
 * 依据（逐字取自依赖源码）：
 *   · 通道名 plugin.csdcorp.com/speech_to_text 与 locales 方法：
 *     speech_to_text_platform_interface 2.5.0 lib/method_channel_speech_to_text.dart。
 *   · locales 返回值形状：SpeechToText.locales() 按 ':' 切分 "localeId:displayName"，
 *     不是 2 段的项会被丢弃（speech_to_text 7.5.0 lib/speech_to_text.dart:611-632）。
 *
 * 已实现：locales（读系统语言）、initialize 的成功应答、stop/cancel 的空操作。
 * 未实现：listen（语音识别需要 @kit.CoreSpeechKit，属独立能力，未迁移前返回可诊断错误，
 *          不伪装成功，也不让它退化成 MissingPluginException）。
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
import i18n from '@ohos.i18n';

const TAG: string = 'SpeechToTextPlugin';
const CHANNEL_NAME: string = 'plugin.csdcorp.com/speech_to_text';
const UNIMPLEMENTED: string = 'UnimplementedError';

export default class SpeechToTextPlugin implements FlutterPlugin, MethodCallHandler {
  private channel: MethodChannel | null = null;

  getUniqueClassName(): string {
    // 必须与 pubspec.yaml 的 flutter.plugin.platforms.ohos.pluginClass 逐字一致
    return 'SpeechToTextPlugin';
  }

  onAttachedToEngine(binding: FlutterPluginBinding): void {
    this.channel = new MethodChannel(binding.getBinaryMessenger(), CHANNEL_NAME);
    this.channel.setMethodCallHandler(this);
  }

  onDetachedFromEngine(binding: FlutterPluginBinding): void {
    if (this.channel != null) {
      this.channel.setMethodCallHandler(null);
      this.channel = null;
    }
  }

  onMethodCall(call: MethodCall, result: MethodResult): void {
    if (call.method === 'locales') {
      result.success(this.systemLocales());
    } else if (call.method === 'initialize') {
      result.success(true);
    } else if (call.method === 'stop' || call.method === 'cancel') {
      result.success(true);
    } else if (call.method === 'has_permission') {
      result.success(false);
    } else {
      // 语音识别（listen）等能力尚未迁移：带能力名报错，便于业务侧与日志归因
      result.error(UNIMPLEMENTED, `capability not migrated: ${call.method}`,
        { capability: 'speech_to_text', method: call.method });
    }
  }

  /** 返回 ["localeId:displayName"]；查询失败返回空列表（业务侧会退化为无语言可选，不崩）。 */
  private systemLocales(): Array<ESObject> {
    const out: Array<ESObject> = new Array<ESObject>();
    try {
      const lang: string = i18n.System.getSystemLanguage();
      if (lang.length > 0) {
        const name: string = i18n.System.getDisplayLanguage(lang, lang, true);
        out.push(`${lang}:${name}`);
      }
    } catch (e) {
      Log.w(TAG, `getSystemLanguage failed: ${e}`);
    }
    return out;
  }
}
