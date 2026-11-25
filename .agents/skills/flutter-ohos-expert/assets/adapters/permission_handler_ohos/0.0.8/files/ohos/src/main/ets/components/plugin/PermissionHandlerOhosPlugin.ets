import {
  FlutterPlugin,
  FlutterPluginBinding
} from '@ohos/flutter_ohos/src/main/ets/embedding/engine/plugins/FlutterPlugin';
import MethodChannel, {
  MethodCallHandler,
  MethodResult
} from '@ohos/flutter_ohos/src/main/ets/plugin/common/MethodChannel';
import MethodCall from '@ohos/flutter_ohos/src/main/ets/plugin/common/MethodCall';
import Want from '@ohos.app.ability.Want';
import AbilityAware from '@ohos/flutter_ohos/src/main/ets/embedding/engine/plugins/ability/AbilityAware';
import {
  AbilityPluginBinding
} from '@ohos/flutter_ohos/src/main/ets/embedding/engine/plugins/ability/AbilityPluginBinding';
import common from '@ohos.app.ability.common';
import abilityAccessCtrl, { Permissions } from '@ohos.abilityAccessCtrl';
import { HashMap } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';

/** Bridges the flutter.baseflow.com/permissions/methods channel used by permission_handler. */
class BaseflowPermissionHandler implements MethodCallHandler {
  private context: Context;
  private uiContext: common.UIAbilityContext | null;

  constructor(context: Context, uiContext: common.UIAbilityContext | null) {
    this.context = context;
    this.uiContext = uiContext;
  }

  setUiContext(uiContext: common.UIAbilityContext | null): void {
    this.uiContext = uiContext;
  }

  private static toOhosPermission(permission: number): string | null {
    switch (permission) {
      case 1: return 'ohos.permission.CAMERA';
      case 7: return 'ohos.permission.MICROPHONE';
      case 12: return 'ohos.permission.ACCELEROMETER';
      case 3:
      case 4:
      case 5: return 'ohos.permission.LOCATION';
      case 21:
      case 28:
      case 29:
      case 30: return 'ohos.permission.ACCESS_BLUETOOTH';
      case 31: return 'ohos.permission.GET_WIFI_INFO';
      default: return null;
    }
  }

  private static statusOf(grantStatus: abilityAccessCtrl.GrantStatus): number {
    return grantStatus === abilityAccessCtrl.GrantStatus.PERMISSION_GRANTED ? 1 : 0;
  }

  private async check(permission: number): Promise<number> {
    const name = BaseflowPermissionHandler.toOhosPermission(permission);
    if (name === null) {
      return 0;
    }
    const atManager = abilityAccessCtrl.createAtManager();
    const grantStatus = await atManager.checkAccessToken(this.context.applicationInfo.accessTokenId,
      name as Permissions);
    return BaseflowPermissionHandler.statusOf(grantStatus);
  }

  async onMethodCall(call: MethodCall, result: MethodResult): Promise<void> {
    if (call.method === 'checkPermissionStatus') {
      result.success(await this.check(call.args as number));
      return;
    }
    if (call.method === 'shouldShowRequestPermissionRationale') {
      result.success(false);
      return;
    }
    if (call.method === 'requestPermissions') {
      if (this.uiContext === null) {
        result.error('100', 'uiContext is null', 'it should not be null');
        return;
      }
      const requested = call.args as Array<number>;
      const ids: Array<number> = [];
      const permissions: Array<Permissions> = [];
      for (const id of requested) {
        const name = BaseflowPermissionHandler.toOhosPermission(id);
        if (name !== null && permissions.indexOf(name as Permissions) < 0) {
          ids.push(id);
          permissions.push(name as Permissions);
        }
      }
      if (permissions.length === 0) {
        result.success(new Map<number, number>());
        return;
      }
      const data = await abilityAccessCtrl.createAtManager()
        .requestPermissionsFromUser(this.uiContext, permissions);
      const byName: Map<string, number> = new Map();
      for (let i = 0; i < permissions.length; i++) {
        byName.set(permissions[i] as string, data.authResults[i] === 0 ? 1 : 0);
      }
      const statuses: Map<number, number> = new Map();
      for (const id of ids) {
        const name = BaseflowPermissionHandler.toOhosPermission(id);
        statuses.set(id, name === null ? 0 : (byName.get(name) ?? 0));
      }
      result.success(statuses);
      return;
    }
    if (call.method === 'openAppSettings') {
      if (this.uiContext === null) {
        result.success(false);
        return;
      }
      const wantInfo: Want = {
        bundleName: 'com.huawei.hmos.settings',
        abilityName: 'com.huawei.hmos.settings.MainAbility',
        uri: 'application_info_entry',
        parameters: {
          pushParams: this.context.applicationInfo.name
        }
      };
      try {
        await this.uiContext.startAbility(wantInfo);
        result.success(true);
      } catch (err) {
        result.success(false);
      }
      return;
    }
    result.notImplemented();
  }
}

/** PermissionHandlerOhosPlugin **/
export default class PermissionHandlerOhosPlugin implements FlutterPlugin, MethodCallHandler, AbilityAware {
  private channel: MethodChannel | null = null;
  private baseflowChannel: MethodChannel | null = null;
  private baseflowHandler: BaseflowPermissionHandler | null = null;
  private context: Context | null = null;
  private uiContext: common.UIAbilityContext | null = null;

  constructor() {
  }

  onAttachedToAbility(binding: AbilityPluginBinding): void {
    this.uiContext = binding.getAbility().context;
    this.baseflowHandler?.setUiContext(this.uiContext);
  }

  onDetachedFromAbility(): void {

  }

  getUniqueClassName(): string {
    return "PermissionHandlerPlugin"
  }

  onAttachedToEngine(binding: FlutterPluginBinding): void {
    this.channel = new MethodChannel(binding.getBinaryMessenger(), "com.harmonycandies.permission_handler_ohos");
    this.channel.setMethodCallHandler(this)
    this.context = binding.getApplicationContext();
    this.baseflowChannel = new MethodChannel(binding.getBinaryMessenger(),
      "flutter.baseflow.com/permissions/methods");
    this.baseflowHandler = new BaseflowPermissionHandler(this.context, this.uiContext);
    this.baseflowChannel.setMethodCallHandler(this.baseflowHandler);
  }

  onDetachedFromEngine(binding: FlutterPluginBinding): void {
    if (this.channel != null) {
      this.channel.setMethodCallHandler(null)
    }
    if (this.baseflowChannel != null) {
      this.baseflowChannel.setMethodCallHandler(null)
    }
  }

  async onMethodCall(call: MethodCall, result: MethodResult): Promise<void> {
    if (call.method == "checkPermissionStatus") {
      if (this.context == null) {
        result.error('100', 'context is null', 'it should not be null');
        return;
      }
      let args: ESObject = call.args;
      let atManager = abilityAccessCtrl.createAtManager();
      let grantStatus: abilityAccessCtrl.GrantStatus = await atManager.checkAccessToken(this.context!
        .applicationInfo
        .accessTokenId, args as Permissions,);
      result.success(grantStatus)
    }
    else if (call.method == "openAppSettings") {
      if (this.context == null || this.uiContext == null) {
        result.error('100', 'context and uiContext are null', 'They should not be null');
        return;
      }
      let applicationInfo = this.context!.applicationInfo;
      let wantInfo: Want = {
          bundleName: 'com.huawei.hmos.settings',
          abilityName: 'com.huawei.hmos.settings.MainAbility',
          uri: 'application_info_entry',
          parameters: {
              pushParams : applicationInfo.name
          }
      }
      
      this.uiContext!.startAbility(wantInfo).then(() => {
        result.success(true);
      }).catch((err: BusinessError) => {
        console.error(`openAppSettings failed, code is ${err.code}, message is ${err.message}`);
      })

    }
    else if (call.method == "requestPermissions") {
      let args: ESObject = call.args;

      if (this.uiContext == null) {
        result.error('100', 'uiContext is null', 'it should not be null');
        return;
      }

      if (Array.isArray(args)) {
        let results: HashMap<string, number> = new  HashMap<string, number>();
        // requestPermissionsFromUser
        let permissions: Array<Permissions> = [];
        permissions.push(...args);

        if (permissions.length == 0) {
          result.error('101', 'permissions is empty', 'make sure you pass the permissions');
          return;
        }

        let atManager = abilityAccessCtrl.createAtManager();
        atManager.requestPermissionsFromUser(this.uiContext, permissions).then((data) => {
          let grantStatus: Array<number> = data.authResults;
          let length: number = grantStatus.length;
          for (let i = 0; i < length; i++) {
            results.set(permissions[i], grantStatus[i]);
          }
          result.success(results)
        }).catch((err: BusinessError) => {
          console.error(`requestPermissionsFromUser failed, code is ${err.code}, message is ${err.message}`);
        })
      } else {
        result.error('102', 'permissions is not List<String>', 'make sure you pass the right permissions');
      }
    }
    else {
      result.notImplemented()
    }
  }
}

