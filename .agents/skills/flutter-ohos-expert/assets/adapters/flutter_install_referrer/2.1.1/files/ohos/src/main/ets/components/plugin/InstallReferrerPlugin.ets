/*
 * flutter_install_referrer 的鸿蒙侧实现。
 *
 * 依据（逐字取自依赖源码，不是猜测）：
 *   · 通道名与协议：flutter_install_referrer 2.1.1 的 lib/src/private/pigeon_api.dart
 *     —— Pigeon 生成的 BasicMessageChannel，消息为 null，回复为 [IRInstallationReferrer]。
 *   · 自定义类型编号 129/130/131/132 与枚举顺序：同一文件的 _PigeonCodec 与三个 enum 声明。
 *
 * OHOS 没有 Android install-referrer 的概念。这里不抛 MissingPluginException，
 * 而是返回「手动安装 + debug」这个等价事实：业务侧 updatesSupported() 因此走
 * 「可检查更新」分支，页面正常可用；同时在日志里留下可检索的能力说明。
 */
import {
  BasicMessageChannel,
  FlutterPlugin,
  FlutterPluginBinding,
  Reply,
  StandardMessageCodec,
} from '@ohos/flutter_ohos';
import { ByteBuffer } from '@ohos/flutter_ohos/src/main/ets/util/ByteBuffer';
import Log from '@ohos/flutter_ohos/src/main/ets/util/Log';

const TAG: string = 'InstallReferrerPlugin';
const CHANNEL_NAME: string =
  'dev.flutter.pigeon.flutter_install_referrer.InstallReferrerInternalAPI.detectReferrer';

// Pigeon 自定义类型编号（pigeon_api.dart: _PigeonCodec）
const TYPE_INSTALLATION_TYPE: number = 129;
const TYPE_INSTALLATION_PLATFORM: number = 130;
const TYPE_OS_PLATFORM: number = 131;
const TYPE_REFERRER: number = 132;

// 枚举值（与 Dart 侧声明顺序一致，改顺序会静默取错值）
const IR_TYPE_DEBUG: number = 2;        // IRInstallationType: appStore, test, debug, unknown
const IR_PLATFORM_MANUALLY: number = 9; // IRInstallationPlatform: ..., manually, unknown
const IR_OS_ANDROID: number = 1;        // IRPlatform: ios, android

/** 需要带 Pigeon 自定义类型编号写出的整数。 */
class TaggedInt {
  public tag: number;
  public value: number;

  constructor(tag: number, value: number) {
    this.tag = tag;
    this.value = value;
  }
}

/** IRInstallationReferrer 的鸿蒙侧等价结构。 */
class InstallationReferrer {
  public type: number;
  public installationPlatform: number;
  public platform: number;
  public packageName: string | null;

  constructor(type: number, installationPlatform: number, platform: number, packageName: string | null) {
    this.type = type;
    this.installationPlatform = installationPlatform;
    this.platform = platform;
    this.packageName = packageName;
  }
}

/**
 * Pigeon 自定义 Codec：与 Dart 侧 _PigeonCodec 的 129–132 分支一一对应。
 * 直接用 StandardMessageCodec 会把枚举写成普通 int，Dart 侧 as IRInstallationType 会失败。
 */
class ReferrerCodec extends StandardMessageCodec {
  writeValue(stream: ByteBuffer, value: ESObject): ESObject {
    if (value instanceof InstallationReferrer) {
      const referrer = value as InstallationReferrer;
      stream.writeInt8(TYPE_REFERRER);
      const fields: Array<ESObject> = new Array<ESObject>();
      fields.push(new TaggedInt(TYPE_INSTALLATION_TYPE, referrer.type));
      fields.push(new TaggedInt(TYPE_INSTALLATION_PLATFORM, referrer.installationPlatform));
      fields.push(new TaggedInt(TYPE_OS_PLATFORM, referrer.platform));
      fields.push(referrer.packageName);
      return super.writeValue(stream, fields as ESObject);
    }
    if (value instanceof TaggedInt) {
      const tagged = value as TaggedInt;
      stream.writeInt8(tagged.tag);
      return super.writeValue(stream, tagged.value);
    }
    return super.writeValue(stream, value);
  }
}

export default class InstallReferrerPlugin implements FlutterPlugin {
  private channel: BasicMessageChannel<ESObject> | null = null;

  getUniqueClassName(): string {
    // 必须与 pubspec.yaml 的 flutter.plugin.platforms.ohos.pluginClass 逐字一致
    return 'InstallReferrerPlugin';
  }

  onAttachedToEngine(binding: FlutterPluginBinding): void {
    this.channel = new BasicMessageChannel<ESObject>(
      binding.getBinaryMessenger(), CHANNEL_NAME, new ReferrerCodec());
    this.channel.setMessageHandler({
      onMessage(message: ESObject, reply: Reply<ESObject>): void {
        Log.i(TAG, 'detectReferrer: HarmonyOS 无 install-referrer，返回 manually/debug');
        const referrer = new InstallationReferrer(
          IR_TYPE_DEBUG, IR_PLATFORM_MANUALLY, IR_OS_ANDROID, null);
        const wrapped: Array<ESObject> = new Array<ESObject>();
        wrapped.push(referrer);
        reply.reply(wrapped);
      }
    } as ESObject);
  }

  onDetachedFromEngine(binding: FlutterPluginBinding): void {
    if (this.channel != null) {
      this.channel.setMessageHandler(null);
      this.channel = null;
    }
  }
}
