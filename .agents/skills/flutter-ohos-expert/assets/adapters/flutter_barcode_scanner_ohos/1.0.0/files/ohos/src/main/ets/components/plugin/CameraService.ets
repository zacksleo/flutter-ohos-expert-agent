/**
 * Copyright (c) 2024 Huawei Device Co., Ltd.
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import image from '@ohos.multimedia.image';
import { camera } from '@kit.CameraKit';
import { display } from '@kit.ArkUI';
import { BusinessError } from '@kit.BasicServicesKit';
import { Any, MethodResult } from '@ohos/flutter_ohos';
import { detectBarcode, scanBarcode, scanCore } from '@kit.ScanKit';
import EventChannel, { EventSink, StreamHandler } from '@ohos/flutter_ohos/src/main/ets/plugin/common/EventChannel';
import { MyDebounceSingletonUtil } from './util';
import { ScanMode } from './ScannerUtils';

const TAG = '[CameraService] :';
const IMG_DEFAULT_SIZE_WIDTH: number = px2vp(display.getDefaultDisplaySync().width);
const IMG_DEFAULT_SIZE_HEIGHT: number = px2vp(display.getDefaultDisplaySync().height);

/**
 * 相机服务
 */
class CameraService {
  private cameraManager: camera.CameraManager | undefined = undefined;
  private camerasDevices: Array<camera.CameraDevice> | undefined = undefined;
  private curcamerasDevice: camera.CameraDevice | undefined = undefined;
  private cameraInput: camera.CameraInput | undefined = undefined;
  private photoOutput: camera.PhotoOutput | undefined = undefined;
  private previewOutput: camera.PreviewOutput | undefined = undefined;
  private photoSession: camera.PhotoSession | null = null;
  private context: Context | null = null;
  public imageReceiver: image.ImageReceiver;

  constructor(context: Context, imgReceiver?: image.ImageReceiver) {
    this.context = context;
    const previewSize: camera.Size = { width: 1920, height: 1080 } as camera.Size;
    if (imgReceiver === undefined) {
      this.imageReceiver = image.createImageReceiver(previewSize, image.ImageFormat.JPEG, 1);
    } else {
      this.imageReceiver = image.createImageReceiver(previewSize, imgReceiver.format, imgReceiver.capacity);
    }
  }

  setSize() {
    let maxLen: number = Math.max(IMG_DEFAULT_SIZE_WIDTH, IMG_DEFAULT_SIZE_HEIGHT);
    let minLen: number = Math.min(IMG_DEFAULT_SIZE_WIDTH, IMG_DEFAULT_SIZE_HEIGHT);
    const RATIO: number = 16 / 9;
    const cameraHeight = maxLen;
    const cameraWidth = maxLen / RATIO;
    let size: image.Size = {
      width: cameraWidth,
      height: cameraHeight
    }
  }

  getCameraManager(context: Context): camera.CameraManager {
    return camera.getCameraManager(context);
  }

  async getImageReceiverSurfaceId(receiver: image.ImageReceiver): Promise<string | undefined> {
    let ImageReceiverSurfaceId: string | undefined = undefined;
    if (receiver !== undefined) {
      let ImageReceiverSurfaceId: string = await receiver.getReceivingSurfaceId();
    } else {
      console.error('createImageReceiver failed');
    }
    return ImageReceiverSurfaceId;
  }

  // 创建相机
  async createCamera(cameraManager: camera.CameraManager): Promise<void> {
    if (!this.cameraManager) {
      this.cameraManager = cameraManager;
    }
    // 获取支持的相机设备对象
    this.camerasDevices = this.cameraManager!.getSupportedCameras();
    if (!this.camerasDevices) {
      return;
    }
  }

  // 预览流
  getPreviewProfilesObj(): camera.Profile | undefined {
    // 获取profile对象
    let profiles: camera.CameraOutputCapability =
      this.cameraManager!.getSupportedOutputCapability(this.curcamerasDevice,
        camera.SceneMode.NORMAL_PHOTO); // 获取对应相机设备profiles
    let previewProfiles: Array<camera.Profile> = profiles.previewProfiles;
    let captureSize: camera.Size = { width: 1920, height: 1080 } as camera.Size;
    let previewProfilesObj = previewProfiles.find((profile: camera.Profile) => {
      return profile.size.width === captureSize.width && profile.size.height === captureSize.height;
    });
    if (previewProfilesObj !== undefined) {
      return previewProfilesObj;
    }
    // 设备没有 1920x1080 预览档位时，退回最接近 16:9 的档位；否则 createPreviewOutput 会直接抛错
    let bestIndex: number = -1;
    let bestDelta: number = Number.MAX_VALUE;
    const targetRatio: number = captureSize.width / captureSize.height;
    for (let i = 0; i < previewProfiles.length; i++) {
      const profile: camera.Profile = previewProfiles[i];
      const delta: number = Math.abs(profile.size.width / profile.size.height - targetRatio);
      if (delta < bestDelta) {
        bestDelta = delta;
        bestIndex = i;
      }
    }
    if (bestIndex < 0) {
      return undefined;
    }
    const chosen: camera.Profile = previewProfiles[bestIndex];
    console.info(TAG + 'fallback previewProfile=' + chosen.size.width + 'x' + chosen.size.height);
    return chosen;
  }

  // 初始化相机并开始捕获预览流
  async initCamera(XComponentSurfaceId: string, front: boolean = false): Promise<void> {
    if (!this.camerasDevices) {
      return;
    }
    // 前置/后置缺失时退回第一个可用相机：PC 只有一枚前置相机，默认找后置会拿到 undefined，
    // 后续 getSupportedSceneModes(undefined) 直接抛 7400101 args parse error
    if (front) {
      this.curcamerasDevice =
        this.camerasDevices.find(el => el.cameraPosition === camera.CameraPosition.CAMERA_POSITION_FRONT);
    } else {
      this.curcamerasDevice =
        this.camerasDevices.find(el => el.cameraPosition === camera.CameraPosition.CAMERA_POSITION_BACK);
    }
    if (this.curcamerasDevice === undefined) {
      this.curcamerasDevice = this.camerasDevices[0];
      console.error(TAG + 'requested position not found, fallback to device[0] position=' +
        this.curcamerasDevice.cameraPosition);
    }
    // 获取支持的模式类型
    let sceneModes: Array<camera.SceneMode> = this.cameraManager!.getSupportedSceneModes(this.curcamerasDevice);
    let isSupportPhotoMode: boolean = sceneModes.indexOf(camera.SceneMode.NORMAL_PHOTO) >= 0;
    if (!isSupportPhotoMode) {
      console.error(TAG + 'photo mode not support');
      return;
    }
    // 预览流1
    let previewProfilesObj: camera.Profile | undefined = this.getPreviewProfilesObj();
    if (previewProfilesObj === undefined) {
      console.error(TAG + 'initCamera failed: no preview profile');
      return;
    }
    // 预览流2
    let previewProfilesObj2: camera.Profile | undefined = this.getPreviewProfilesObj();
    // 创建 预览流1 输出对象
    let previewOutput: camera.PreviewOutput =
      this.cameraManager!.createPreviewOutput(previewProfilesObj, XComponentSurfaceId);
    // 创建 预览流2 输出对象
    let imageReceiverSurfaceId: string = await this.imageReceiver.getReceivingSurfaceId();
    let previewOutput2: camera.PreviewOutput =
      this.cameraManager!.createPreviewOutput(previewProfilesObj2, imageReceiverSurfaceId);
    // 创建cameraInput对象
    this.cameraInput = this.cameraManager!.createCameraInput(this.curcamerasDevice);
    // 打开相机
    await this.cameraInput.open();
    // 会话流程
    this.photoSession =
      this.cameraManager!.createSession(camera.SceneMode.NORMAL_PHOTO) as camera.PhotoSession;
    // 开始配置会话
    this.photoSession.beginConfig();
    // 把CameraInput加入到会话
    this.photoSession.addInput(this.cameraInput);
    // 把 预览流1 加入到会话
    this.photoSession.addOutput(previewOutput);
    // 把 预览流2 加入到会话
    this.photoSession.addOutput(previewOutput2);
    // 提交配置信息
    await this.photoSession.commitConfig();
    // 会话开始
    await this.photoSession.start();
    // 对焦模式
    this.setFocusMode(camera.FocusMode.FOCUS_MODE_CONTINUOUS_AUTO);
  }

  // 预览帧走 ImageReceiver：实测该接口把 previewOutput 的原始 NV21 数据放在 JPEG 分量里返回，
  // 因此这里取 JPEG 分量后直接按 NV21 交给 ScanKit（不再走 createImageSource，JPEG 头解码必然失败）。
  onImageArrival(receiver: image.ImageReceiver, result: MethodResult | undefined, rescan: boolean = false,
    imageStreamSink: EventSink | null, scanMode: ScanMode,
    callback: ((r: detectBarcode.DetectResult) => void) | null): void {
    receiver.on('imageArrival', () => {
      receiver.readNextImage((err: BusinessError, nextImage: image.Image) => {
        if (err || nextImage === undefined) {
          result!.error("onImageArrival", "nextImage is undefined", null);
          console.error(TAG + 'nextImage is undefined');
          return;
        }
        const width: number = nextImage.size.width;
        const height: number = nextImage.size.height;
        nextImage.getComponent(image.ComponentType.JPEG, (errJ: BusinessError, imgComponent: image.Component) => {
          if (!errJ && imgComponent !== undefined && imgComponent.byteBuffer) {
            this.decodeImageBuffer(imgComponent, width, height, result, rescan,
              imageStreamSink, scanMode, callback);
          } else {
            result!.error("onImageArrival", "byteBuffer is null", null);
            console.error(TAG + 'byteBuffer is null');
          }
          nextImage.release();
        })
      })
    })
  }

  // 预览帧宽高来自 image.Image.size；按原厂实现把分量缓冲直接视为 NV21
  decodeImageBuffer(imgComponent: image.Component, width: number, height: number,
    result: MethodResult | undefined, rescan: boolean = false,
    imageStreamSink: EventSink | null, scanMode: ScanMode,
    callback: ((r: detectBarcode.DetectResult) => void) | null) {
    if (MyDebounceSingletonUtil.getInstance().isDebounced(TAG + 'Debounced', 800)) {
      return;
    }
    let byteImg: detectBarcode.ByteImage = {
      byteBuffer: imgComponent.byteBuffer,
      width: width,
      height: height,
      format: detectBarcode.ImageFormat.NV21
    };
    const scanTypes = this.getType(scanMode);
    let options: scanBarcode.ScanOptions = {
      scanTypes: scanTypes,
      enableMultiMode: false,
      enableAlbum: false
    };
    detectBarcode.decodeImage(byteImg, options).then((detectBarcode: detectBarcode.DetectResult) => {
      if (rescan) {
        if (detectBarcode.scanResults && detectBarcode.scanResults.length) {
          imageStreamSink!.success(detectBarcode.scanResults[0].originalValue);
        }
      }
      callback && callback(detectBarcode);
    }).catch((error: BusinessError) => {
      console.error(TAG + 'decodeImage error str=' + String(error));
      if (rescan) {
        imageStreamSink!.error("decodeImageBuffer", "The image decode err", null);
      }
      result!.error("decodeImageBuffer", "The image decode err", null);
    })
  }

  // 获取扫描类型
  getType(scanMode: ScanMode = ScanMode.both) {
      if (scanMode == ScanMode.barcode) {
        return [scanCore.ScanType.ONE_D_CODE];
      } else if (scanMode == ScanMode.qr) {
        return [scanCore.ScanType.TWO_D_CODE];
      } else if (scanMode == ScanMode.both) {
        return [scanCore.ScanType.ONE_D_CODE, scanCore.ScanType.TWO_D_CODE];
      } else {
        return [scanCore.ScanType.FORMAT_UNKNOWN];
      }
  }

  // 变焦
  setZoomRatio(scalValue: number) {
    // 判断是否支持连续自动变焦模式
    let focusModeStatus: boolean = false;
    try {
      let status: boolean = this.photoSession!.isFocusModeSupported(camera.FocusMode.FOCUS_MODE_CONTINUOUS_AUTO);
      focusModeStatus = status;
    } catch (error) {
      let err = error as BusinessError;
      console.error(`${TAG}Failed to check whether the focus mode is supported. error: ${JSON.stringify(err)}`);
    }
    if (focusModeStatus) {
      // 设置连续自动变焦模式
      try {
        this.photoSession!.setFocusMode(camera.FocusMode.FOCUS_MODE_CONTINUOUS_AUTO);
      } catch (error) {
        let err = error as BusinessError;
        console.error(`${TAG}Failed to set the focus mode. error: ${JSON.stringify(err)}`);
      }
    }
    // 获取相机支持的可变焦距比范围
    let zoomRatioRange: Array<number> = [];
    try {
      zoomRatioRange = this.photoSession!.getZoomRatioRange();
    } catch (error) {
      let err = error as BusinessError;
      console.error(`${TAG}Failed to get the zoom ratio range. error: ${JSON.stringify(err)}`);
    }
    if (zoomRatioRange.length <= 0) {
      return;
    }
    let ratioValue = 1
    if (scalValue < zoomRatioRange[0]) {
      ratioValue = zoomRatioRange[0]
    } else if (scalValue > zoomRatioRange[1]) {
      ratioValue = zoomRatioRange[1]
    } else {
      ratioValue = scalValue
    }
    // 设置可变焦距比
    try {
      this.photoSession!.setZoomRatio(ratioValue);
    } catch (error) {
      let err = error as BusinessError;
      console.error(`${TAG}Failed to set the zoom ratio value. error: ${JSON.stringify(err)}`);
    }
  }

  // 手电筒开关
  setTorchMode(isOpen: boolean) {
    if (!this.isTorchSupported()) {
      return;
    }
    const newMode = isOpen ? camera.TorchMode.ON : camera.TorchMode.OFF;
    if (!this.isTorchModeSupported(newMode)) {
      return;
    }
    try {
      const torchMode = this.cameraManager!.getTorchMode();
      this.cameraManager!.setTorchMode(newMode);
      console.info(TAG + ' setTorchMode success');
    } catch (error) {
      console.error(TAG + 'setTorchMode err' + JSON.stringify(error));
    }
  }

  // 支持手电筒
  isTorchSupported(): boolean {
    let isSupported = this.cameraManager!.isTorchSupported();
    return isSupported;
  }

  // 支持设置手电筒
  isTorchModeSupported(torchMode: camera.TorchMode): boolean {
    let isSupported = this.cameraManager!.isTorchModeSupported(torchMode);
    return isSupported;
  }

  // 闪光灯开关
  setFlashMode(result: MethodResult, isOpen: boolean): void {
    // 设备是否支持闪光灯，可使用方法hasFlash
    // 设备是否支持指定的闪光灯模式，可使用方法isFlashModeSupported
    if (!this.hasFlash()) {
      result.error("setFlashMode hasFlash", "The camera device does not have flash.", null);
      return;
    }
    const newMode = isOpen ? camera.FlashMode.FLASH_MODE_OPEN : camera.FlashMode.FLASH_MODE_CLOSE;

    if (!this.isFlashModeSupported(newMode)) {
      result.error("setFlashMode isFlashModeSupported", " The flash mode is unsupported.", null);
      return;
    }
    try {
      this.photoSession!.setFlashMode(newMode);
      result.success(null);
    } catch (error) {
      result.error("setFlashMode", "The setFlashMode call failed", null);
    }
  }

  // 检测是否有闪光灯
  hasFlash(): boolean {
    let status: boolean = false;
    try {
      status = this.photoSession!.hasFlash();
    } catch (error) {
      // 失败返回错误码error.code并处理
      let err = error as BusinessError;
      console.error(`The hasFlash call failed. error code: ${err.code}`);
    }
    return status;
  }

  //检测闪光灯模式是否支持
  isFlashModeSupported(mode: camera.FlashMode): boolean {
    let status: boolean = false;
    try {
      status = this.photoSession!.isFlashModeSupported(mode);
    } catch (error) {
      // 失败返回错误码error.code并处理
      let err = error as BusinessError;
      console.error(`The isFlashModeSupported call failed. error code: ${err.code}`);
    }
    return status;
  }

  /**
   * 对焦模式
   */
  setFocusMode(focusMode: camera.FocusMode): void {
    // 检测对焦模式是否支持
    let isSupported = this.photoSession!.isFocusModeSupported(focusMode);
    // 设置对焦模式
    if (!isSupported) {
      return;
    }
    this.photoSession!.setFocusMode(focusMode);
  }

  /**
   * 以指定参数触发一次拍照
   */
  takePicture() {
    let photoSetting: camera.PhotoCaptureSetting = {
      rotation: camera.ImageRotation.ROTATION_0,
      quality: camera.QualityLevel.QUALITY_LEVEL_MEDIUM,
      mirror: false
    };
    this.photoOutput?.capture(photoSetting);
  }

  // 切换前置后置前释放相机流
  async preFrontRelease() {
    await this.photoSession?.release()
    await this.cameraInput?.close();
    await this.photoOutput?.release();
    await this.previewOutput?.release();
  }

  /**
   * 释放相机
   */
  async releaseCamera() {
    await this.photoSession?.release();
    await this.cameraInput?.close();
    await this.photoOutput?.release();
    await this.previewOutput?.release();
    await this.imageReceiver.release();
  }
}

export { CameraService }