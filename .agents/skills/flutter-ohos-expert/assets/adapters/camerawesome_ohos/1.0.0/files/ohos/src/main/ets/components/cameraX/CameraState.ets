/*
 * Copyright (C) 2024 Huawei Device Co., Ltd.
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

import { Any, SurfaceTextureEntry, TextureRegistry } from '@ohos/flutter_ohos'
import { EventSink, StreamHandler } from '@ohos/flutter_ohos/src/main/ets/plugin/common/EventChannel'
import { camera } from '@kit.CameraKit'
import { BusinessError } from '@kit.BasicServicesKit'
import Logger from '../utils/Logger'
import CameraUtils from '../utils/CameraUtils'
import { PreviewSize, Result, ExifPreferences } from '../cameraX/Pigeon'
import { ImageAnalysisBuilder, AspectRatio } from '../cameraX/ImageAnalysisBuilder'
import { abilityAccessCtrl, Permissions, UIAbility } from '@kit.AbilityKit'
import { image } from '@kit.ImageKit'
import { fileIo } from '@kit.CoreFileKit'
import { media } from '@kit.MediaKit'
import { Constants } from '../cameraX/Constants';
import { sensor } from '@kit.SensorServiceKit'
import { geoLocationManager } from '@kit.LocationKit';
import { effectKit } from "@kit.ArkGraphics2D";
import { ArkTSUtils } from '@kit.ArkTS'

export enum CaptureMode {
    PHOTO = 'PHOTO',
    VIDEO = 'VIDEO',
    PREVIEW = 'PREVIEW',
    ANALYSIS_ONLY = 'ANALYSIS_ONLY'
}

const TAG: string = 'CameraState'

export class CameraState implements StreamHandler {
    private events: EventSink | null = null
    private textureEntry: SurfaceTextureEntry | undefined = undefined
    private surfaceId: number = -1
    private uiAbility: UIAbility | undefined = undefined
    private cameraManager: camera.CameraManager | undefined = undefined
    private cameraDevice: camera.CameraDevice | undefined = undefined
    // 相机会话
    private session: camera.PhotoSession | camera.VideoSession | undefined = undefined;
    private cameraInput: camera.CameraInput | undefined = undefined;
    private previewOutput: camera.PreviewOutput | undefined = undefined;
    private previewOutput1: camera.PreviewOutput | undefined = undefined;
    private photoOutput: camera.PhotoOutput | undefined = undefined;
    private videoOutput: camera.VideoOutput | undefined = undefined;
    private avRecorder: media.AVRecorder | undefined = undefined;
    private _captureMode: string = CaptureMode.PHOTO
    private _enableImageStream: boolean = false
    private _exifPreferences: ExifPreferences = new ExifPreferences(false)
    private _sensor: string = 'BACK'
    private _aspectRatio: string = AspectRatio.RATIO_4_3
    private zoom: number = 0
    private _mirrorFrontCamera: boolean = false
    private enablePhysicalButton: boolean = false
    private flashMode: string = 'AUTO'
    private isRecording: boolean = false;
    private _videoPath: string | undefined = undefined
    private _enableAudioRecording: boolean = true
    private previewProfilesArray: Array<camera.Profile> | undefined = undefined
    private photoProfilesArray: Array<camera.Profile> | undefined = undefined
    private _colorMatrix: Array<number> = []
    private _imageAnalysisBuilder: ImageAnalysisBuilder | undefined = undefined
    // 拍照结果监听
    private _handlePhotoCb: (photo: camera.Photo) => void = () => {
    }
    private videoFd: number | undefined = undefined

    lock_: ArkTSUtils.locks.AsyncLock = new ArkTSUtils.locks.AsyncLock();

    // 推荐预览分辨率之一
    private previewProfileObj: camera.Profile = {
        format: 1003,
        size: {
            width: 1920,
            height: 1080
        }
    };
    // 推荐录像分辨率之一
    private videoProfileObj: camera.VideoProfile = {
        format: 1003,
        size: {
            width: 1920,
            height: 1080
        },
        frameRateRange: {
            min: 30,
            max: 60
        }
    };

    constructor(uiAbility: UIAbility, textureRegistry: TextureRegistry, textureId: number, sensor: string,
        aspectRatio: string, zoom: number,
        mirrorFrontCamera: boolean, enablePhysicalButton: boolean, flashMode: string, captureMode: string,
        enableImageStream: boolean,
        exifPreferences: ExifPreferences) {
        this.uiAbility = uiAbility
        this.textureEntry = textureRegistry!!.registerTexture(textureId)
        this.surfaceId = this.textureEntry.getSurfaceId()
        this._sensor = sensor
        this._aspectRatio = aspectRatio
        this.zoom = zoom
        this._mirrorFrontCamera = mirrorFrontCamera
        this.enablePhysicalButton = enablePhysicalButton
        this.flashMode = flashMode
        this._captureMode = captureMode
        this.enableImageStream = enableImageStream
        this._exifPreferences = exifPreferences
    }

    onListen(args: Any, events: EventSink): void {
        this.imageAnalysisBuilder!!.previewStreamSink = events
    }

    onCancel(args: Any): void {
        if (this.events != null) {
            this.imageAnalysisBuilder!!.previewStreamSink!!.endOfStream()
            this.imageAnalysisBuilder!!.previewStreamSink = undefined
        }
    }

    /**
     * 初始化相机
     *
     * @param sensor 相机位置
     * @param aspectRatio 纵横比
     * @param zoom 缩放比
     * @param mirrorFrontCamera 是否镜像拍照
     * @param enablePhysicalButton 是否支持物理按钮
     * @param flashMode 闪光灯模式
     * @param captureMode 捕捉模式
     * @param enableImageStream 启用图像流
     * @param exifPreferences 是否保存GPS信息
     * @returns
     */
    async initCamera(): Promise<boolean> {
        return this.lock_.lockAsync(async () => {
            await this.releaseCamera()

            // 获取相机管理器实例
            this.cameraManager = this.getCameraManagerFn();
            if (this.cameraManager === undefined) {
                Logger.error(TAG, 'cameraManager is undefined');
                return false;
            }

            // 获取支持指定的相机设备对象
            this.cameraDevice = this.getCameraDevice(this._sensor)

            // 创建相机输入流
            try {
                this.cameraInput = this.cameraManager.createCameraInput(this.cameraDevice);
            } catch (error) {
                let err = error as BusinessError;
                Logger.error(TAG, 'Failed to createCameraInput errorCode = ' + err.code);
            }
            if (this.cameraInput === undefined) {
                return false;
            }

            // 监听cameraInput错误信息
            this.cameraInput.on('error', this.cameraDevice, (error: BusinessError) => {
                Logger.error(`Camera input error code: ${error.code}`);
            })

            // 打开相机
            await this.cameraInput.open();

            // 获取支持的模式类型
            let sceneModes: Array<camera.SceneMode> = this.cameraManager.getSupportedSceneModes(this.cameraDevice);
            let isSupportPhotoMode: boolean = sceneModes.indexOf(camera.SceneMode.NORMAL_PHOTO) >= 0;
            if (!isSupportPhotoMode) {
                Logger.error(TAG, 'photo mode not support');
                return false;
            }
            // 获取相机设备支持的输出流能力
            let cameraOutputCap: camera.CameraOutputCapability =
                this.cameraManager.getSupportedOutputCapability(this.cameraDevice, camera.SceneMode.NORMAL_PHOTO);
            if (!cameraOutputCap) {
                Logger.error(TAG, "cameraManager.getSupportedOutputCapability error");
                return false;
            }
            Logger.info(TAG, "outputCapability: " + JSON.stringify(cameraOutputCap));

            this.previewProfilesArray = cameraOutputCap.previewProfiles;
            if (!this.previewProfilesArray) {
                Logger.error(TAG, "createOutput previewProfilesArray == null || undefined");
            }

            this.photoProfilesArray = cameraOutputCap.photoProfiles;
            if (!this.photoProfilesArray) {
                Logger.error(TAG, "createOutput photoProfilesArray == null || undefined");
            }

            // 创建预览输出流,其中参数 surfaceId 参考上文 XComponent 组件，预览流为XComponent组件提供的surface
            try {
                this.previewOutput =
                    this.cameraManager.createPreviewOutput(this.getPreviewOrPhotoProfile(this.previewProfilesArray),
                        this.surfaceId?.toString());
            } catch (error) {
                let err = error as BusinessError;
                Logger.error(`Failed to create the PreviewOutput instance. error code: ${err.code}`);
            }
            if (this.previewOutput === undefined) {
                return false;
            }
            // 监听预览输出错误信息
            this.previewOutput.on('error', (error: BusinessError) => {
                Logger.error(`Preview output error code: ${error.code}`);
            });

            // 如果图像分析，需要创建第二路预览流
            if (this.enableImageStream && this.imageAnalysisBuilder) {
                // 创建预览输出流,其中参数 surfaceId 参考上文 XComponent 组件，预览流为XComponent组件提供的surface
                try {
                    if (this.imageAnalysisBuilder.surfaceId) {
                        this.previewOutput1 =
                            this.cameraManager.createPreviewOutput(this.getPreviewOrPhotoProfile(this.previewProfilesArray),
                                this.imageAnalysisBuilder.surfaceId)
                        Logger.debug(TAG, 'previewOutput1 is created!');
                    } else {
                        this.imageAnalysisBuilder.initCameraFun = this.initCamera
                        Logger.debug(TAG, 'previewOutput1 is created err, surfaceId is null!');
                        return false
                    }
                } catch (error) {
                    let err = error as BusinessError;
                    Logger.error(TAG, `Failed to create the PreviewOutput1 instance. error code: ${err.code}`);
                }
            }

            if (this.captureMode === CaptureMode.PHOTO) {
                // 创建拍照输出流
                try {
                    this.photoOutput =
                        this.cameraManager.createPhotoOutput(this.getPreviewOrPhotoProfile(this.photoProfilesArray));
                } catch (error) {
                    let err = error as BusinessError;
                    Logger.error(TAG, 'Failed to createPhotoOutput errorCode = ' + err.code);
                }
                if (this.photoOutput === undefined) {
                    return false;
                }
            } else if (this.captureMode === CaptureMode.VIDEO && this._videoPath) {
                // 获取相机设备支持的输出流能力
                let videoCameraOutputCap: camera.CameraOutputCapability =
                    this.cameraManager.getSupportedOutputCapability(this.cameraDevice, camera.SceneMode.NORMAL_VIDEO);
                if (videoCameraOutputCap == undefined || videoCameraOutputCap.videoProfiles.length < 1) {
                    return false
                }
                this.videoProfileObj =
                    this.getVideoProfile(videoCameraOutputCap.videoProfiles) as camera.VideoProfile

                this.avRecorder = await this.createAVRecorder();
                if (this.avRecorder === undefined) {
                    Logger.error(TAG, 'Failed to create the avRecorder.');
                    return false;
                }
                await this.prepareAVRecorder()
                try {
                    let videoSurfaceId = await this.avRecorder.getInputSurface()
                    // 创建videoOutPut输出对象
                    this.videoOutput = this.createVideoOutputFn(this.cameraManager, videoSurfaceId);
                } catch(error) {
                    Logger.error(TAG, `Failed to getInputSurface by avRecorder. error = ${(error as BusinessError).message}`);
                    return false
                }
                if (this.videoOutput === undefined) {
                    Logger.error(TAG, 'Failed to create the video stream.');
                    return false;
                }
            }

            //创建会话
            try {
                if (this.captureMode === CaptureMode.VIDEO) {
                    this.session = this.cameraManager.createSession(camera.SceneMode.NORMAL_VIDEO) as camera.VideoSession;
                } else {
                    this.session = this.cameraManager.createSession(camera.SceneMode.NORMAL_PHOTO) as camera.PhotoSession;
                }
            } catch (error) {
                let err = error as BusinessError;
                Logger.error(TAG, 'Failed to create the session instance. errorCode = ' + err.code);
            }
            if (this.session === undefined) {
                return false;
            }
            // 监听session错误信息
            this.session.on('error', (error: BusinessError) => {
                Logger.error(`Capture session error code: ${error.code}`);
            });

            // 开始配置会话
            try {
                this.session.beginConfig();
            } catch (error) {
                let err = error as BusinessError;
                Logger.error(TAG, 'Failed to beginConfig. errorCode = ' + err.code);
            }

            // 向会话中添加相机输入流
            try {
                this.session.addInput(this.cameraInput);
            } catch (error) {
                let err = error as BusinessError;
                Logger.error(TAG, 'Failed to addInput. errorCode = ' + err.code);
            }

            // 向会话中添加预览输出流
            try {
                if (this.previewOutput) {
                    this.session.addOutput(this.previewOutput)
                }
                if (this.previewOutput1) {
                    this.session.addOutput(this.previewOutput1)
                }
            } catch (error) {
                let err = error as BusinessError;
                Logger.error(TAG, 'Failed to addOutput(previewOutput). errorCode = ' + err.code);
            }

            if (this.captureMode == CaptureMode.PHOTO) {
                if (this.photoOutput === undefined) {
                    return false;
                }

                // 拍照监听事件
                this.photoOutputCallBack();

                // 向会话中添加拍照输出流
                try {
                    this.session.addOutput(this.photoOutput);
                } catch (error) {
                    let err = error as BusinessError;
                    Logger.error(TAG, 'Failed to addOutput(photoOutput). errorCode = ' + err.code);
                }
            } else if (this.captureMode === CaptureMode.VIDEO && this._videoPath) {
                if (this.videoOutput === undefined) {
                    return false;
                }

                // 向会话中添加视频输出流
                try {
                    this.session.addOutput(this.videoOutput)
                } catch (error) {
                    let err = error as BusinessError;
                    Logger.error(TAG, 'Failed to addOutput(photoOutput). errorCode = ' + err.code);
                }
            }

            // 提交会话配置
            await this.session.commitConfig();

            // 设置闪光灯模式
            this.setFlashFn(this.flashMode)
            this.setZoom(this.zoom)

            try {
                // 启动会话
                await this.session.start().then(() => {
                    Logger.info(TAG, 'Promise returned to indicate the session start success.');
                    this.imageAnalysisBuilder?.start()
                })
            } catch (e) {
                Logger.error(TAG, 'Promise returned to indicate the session start error.');
            }
            return true;
        })
    }

    getPreviewOrPhotoProfile(profiles: camera.Profile[]): camera.Profile {
        let profile = this.previewProfileObj
        for (let i = profiles.length - 1; i >= 0; i--) {
            const pf = profiles[i];
            if (pf.size.width / pf.size.height === CameraUtils.getPreconfigRatioNum(this.aspectRatio)) {
                profile = pf
                break
            }
        }
        return profile
    }

    getVideoProfile(profiles: camera.VideoProfile[]): camera.VideoProfile {
        let profile = this.videoProfileObj
        for (let i = profiles.length - 1; i >= 0; i--) {
            const pf = profiles[i];
            let ratio = pf.size.width / pf.size.height
            let targetRatio = CameraUtils.getPreconfigRatioNum(this.aspectRatio)
            if (this._sensor == 'FRONT' && this.aspectRatio == AspectRatio.RATIO_4_3) {
                // 前置摄像头录像暂不支持4：3纵横比，改用16：9
                targetRatio = CameraUtils.getPreconfigRatioNum(AspectRatio.RATIO_16_9)
            }
            if (pf.format == camera.CameraFormat.CAMERA_FORMAT_YUV_420_SP && ratio === targetRatio &&
                pf.size.width % 64 === 0) {
                return pf
            }
        }
        return profile
    }

    async getImageReceiverSurfaceId(receiver: image.ImageReceiver): Promise<string | undefined> {
        let imageReceiverSurfaceId: string | undefined = undefined;
        if (receiver !== undefined) {
            Logger.info(TAG, 'receiver is not undefined');
            imageReceiverSurfaceId = await receiver.getReceivingSurfaceId();
            Logger.info(`ImageReceived id: ${imageReceiverSurfaceId}`);
        } else {
            Logger.error(TAG, 'createImageReceiver failed');
        }
        return imageReceiverSurfaceId;
    }

    initFd(): number {
        Logger.info(TAG, 'initFd is called');
        let file: fileIo.File = fileIo.openSync(this._videoPath, fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE);
        return file.fd;
    }

    async prepareAVRecorder(): Promise<void> {
        Logger.info(TAG, 'prepareAVRecorder is called');

        try {
            let atManager = abilityAccessCtrl.createAtManager();
            let permissions: Array<Permissions> = ['ohos.permission.MICROPHONE'];
            await atManager.requestPermissionsFromUser(this.uiAbility!!.context, permissions)
        } catch (err) {
            Logger.info(TAG, `requestPermissionsFromUser call Failed! error: ${(err as BusinessError).code}`);
            return
        }
        ///data/storage/el2/base/cache/test/
        if (this._videoPath === undefined) {
            return
        }
        this.videoFd = this.initFd();

        let videoConfig: media.AVRecorderConfig = {
            videoSourceType: media.VideoSourceType.VIDEO_SOURCE_TYPE_SURFACE_YUV,
            profile: {
                fileFormat: media.ContainerFormatType.CFT_MPEG_4,
                videoBitrate: Constants.VIDEO_BITRATE,
                videoCodec: media.CodecMimeType.VIDEO_AVC,
                videoFrameWidth: this.videoProfileObj!!.size.width,
                videoFrameHeight: this.videoProfileObj!!.size.height,
                videoFrameRate: this.videoProfileObj!!.frameRateRange.max
            },
            url: `fd://${this.videoFd.toString()}`,
            rotation: this.cameraDevice?.cameraOrientation
        };

        if (this._enableAudioRecording) {
            videoConfig.audioSourceType = media.AudioSourceType.AUDIO_SOURCE_TYPE_MIC
            videoConfig.profile.audioBitrate = Constants.AUDIO_BITRATE
            videoConfig.profile.audioChannels = Constants.AUDIO_CHANNELS
            videoConfig.profile.audioCodec = media.CodecMimeType.AUDIO_AAC
            videoConfig.profile.audioSampleRate = Constants.AUDIO_SAMPLE_RATE
        }

        Logger.info(TAG, `prepareAVRecorder videoConfig: ${JSON.stringify(videoConfig)}`);
        await this.avRecorder!!.prepare(videoConfig).catch((err: BusinessError): void => {
            Logger.error(TAG, `prepareAVRecorder prepare err: ${JSON.stringify(err)}`);
        });
    }

    // 暂停录制对应的流程
    async pauseRecordingProcess() {
        if (this.avRecorder != undefined && this.avRecorder.state === 'started') { // 仅在started状态下调用pause为合理状态切换
            await this.avRecorder.pause();
            await this.videoOutput!!.stop(); // 停止相机出流
        }
    }

    // 恢复录制对应的流程
    async resumeRecordingProcess() {
        if (this.avRecorder != undefined && this.avRecorder.state === 'paused') { // 仅在paused状态下调用resume为合理状态切换
            await this.videoOutput!!.start(); // 启动相机出流
            await this.avRecorder.resume();
        }
    }

    async createAVRecorder(): Promise<media.AVRecorder | undefined> {
        let avRecorder: media.AVRecorder | undefined = undefined;
        try {
            avRecorder = await media.createAVRecorder();
        } catch (error) {
            Logger.error(TAG, `createAVRecorder error: ${error}`);
        }
        return avRecorder;
    }

    /**
     * 创建videoOutPut输出对象
     */
    createVideoOutputFn(cameraManager: camera.CameraManager, surfaceId: string): camera.VideoOutput | undefined {
        let videoOutput: camera.VideoOutput | undefined = undefined;
        try {
            videoOutput = cameraManager.createVideoOutput(this.videoProfileObj, surfaceId);
            Logger.info(TAG, `createVideoOutputFn success: ${videoOutput}`);
        } catch (error) {
            let err = error as BusinessError;
            Logger.error(TAG, `createVideoOutputFn failed: ${JSON.stringify(err)}`);
        }
        return videoOutput;
    }

    getCameraDevice(sensor: string): camera.CameraDevice | undefined {
        // 获取支持指定的相机设备对象
        let cameras = this.getSupportedCamerasFn(this.cameraManager!!);
        if (cameras.length < 1) {
            return undefined
        }

        // 相机位置
        let cameraPosition: number =
            sensor === 'BACK' ? camera.CameraPosition.CAMERA_POSITION_BACK : camera.CameraPosition.CAMERA_POSITION_FRONT

        return cameras.find((cd: camera.CameraDevice) => {
            return cd.cameraPosition == cameraPosition
        })
    }

    isVideoRecordingAndImageAnalysisSupported(sensor: string, result: Result<boolean>) {
        // 相机位置
        let cameraDevices = this.getCameraDevice(sensor)
        let coc: camera.CameraOutputCapability | undefined =
            this.cameraManager?.getSupportedOutputCapability(cameraDevices, camera.SceneMode.NORMAL_VIDEO)
        if (coc === undefined || coc.videoProfiles.length < 1) {
            result.success(false)
        }
        result.success(true)
    }


    /**
     * 启动录制
     */
    async startVideo(): Promise<void> {
        Logger.info(TAG, 'startVideo is called');
        try {
            await this.videoOutput?.start();
            await this.avRecorder?.start();
            this.isRecording = true;
        } catch (error) {
            let err = error as BusinessError;
            Logger.error(TAG, `startVideo err: ${JSON.stringify(err)}`);
        }
        Logger.info(TAG, 'startVideo End of call');
    }

    /**
     * 停止录制
     */
    async stopVideo(): Promise<void> {
        Logger.info(TAG, 'stopVideo is called');
        if (!this.isRecording) {
            Logger.info(TAG, 'not in recording');
            return;
        }
        try {
            if (this.avRecorder) {
                await this.avRecorder.stop();
            }
            if (this.videoOutput) {
                await this.videoOutput.stop();
            }
            if (this.videoFd) {
                fileIo.closeSync(this.videoFd)
            }
            this.isRecording = false;
        } catch (error) {
            let err = error as BusinessError;
            Logger.error(TAG, `stopVideo err: ${JSON.stringify(err)}`);
        }
        Logger.info(TAG, 'stopVideo End of call');
    }

    /**
     * 设置分辨率
     *
     * @param size
     */
    setPreviewSize(size: camera.Size): void {
        let previewOutSize = this.previewOutput?.getActiveProfile().size
        let cameraOrentation = this.cameraDevice?.cameraOrientation
        if (size != undefined) {
            if (cameraOrentation === 90 || cameraOrentation === 270) {
                previewOutSize!!.width = size.height
                previewOutSize!!.height = size.width
            } else {
                previewOutSize!!.width = size.width
                previewOutSize!!.height = size.height
            }
        }
    }

    /**
     * 获取支持指定的相机设备对象
     */
    getSupportedCamerasFn(cameraManager: camera.CameraManager): Array<camera.CameraDevice> {
        let supportedCameras: Array<camera.CameraDevice> = [];
        try {
            supportedCameras = cameraManager.getSupportedCameras();
            Logger.info(TAG, `getSupportedCameras success: ${supportedCameras}, length: ${supportedCameras?.length}`);
        } catch (error) {
            let err = error as BusinessError;
            Logger.error(TAG, `getSupportedCameras failed: ${JSON.stringify(err)}`);
        }
        return supportedCameras;
    }

    /**
     * 获取相机管理器实例
     */
    getCameraManagerFn(): camera.CameraManager | undefined {
        if (this.cameraManager) {
            return this.cameraManager;
        }
        let cameraManager: camera.CameraManager | undefined = undefined;
        try {
            cameraManager = camera.getCameraManager(this.uiAbility!!.context);
            Logger.info(TAG, `getCameraManager success: ${cameraManager}`);
        } catch (error) {
            let err = error as BusinessError;
            Logger.error(TAG, `getCameraManager failed: ${JSON.stringify(err)}`);
        }
        return cameraManager;
    }

    /**
     * 闪关灯
     */
    setFlashFn(flashMode: string): void {
        try {
            // 检测是否有闪关灯
            let hasFlash = this.session!!.hasFlash();
            if (!hasFlash) {
                Logger.error(TAG, `hasFlash success, hasFlash: ${hasFlash}`);
                return
            }

            let mode: camera.FlashMode = camera.FlashMode.FLASH_MODE_AUTO
            switch (flashMode) {
                case 'NONE':
                    mode = camera.FlashMode.FLASH_MODE_CLOSE
                    break
                case 'ON':
                    mode = camera.FlashMode.FLASH_MODE_OPEN
                    break
                case 'AUTO':
                    mode = camera.FlashMode.FLASH_MODE_AUTO
                    break
                case 'ALWAYS':
                    mode = camera.FlashMode.FLASH_MODE_ALWAYS_OPEN
                    break
            }
            // 检测闪光灯模式是否支持
            let isFlashModeSupported = this.session!!.isFlashModeSupported(mode);
            if (!isFlashModeSupported) {
                Logger.error(TAG, `isFlashModeSupported success, isFlashModeSupported: ${isFlashModeSupported}`);
                return
            }
            // 设置闪光灯模式
            this.session?.setFlashMode(mode);
            this.flashMode = flashMode
        } catch (e) {
            Logger.error(TAG, `setFlashFn error: ${(e as BusinessError).code}`);
        }
    }

    /**
     * 设置缩放比
     */
    setZoom(zoom: number): void {
        // 检测对焦模式是否支持
        Logger.info(TAG, `setZoom is called`);
        this.session?.setZoomRatio(zoom)
    }

    /**
     * 对焦模式
     */
    setFocusMode(focusMode: camera.FocusMode): void {
        // 检测对焦模式是否支持
        Logger.info(TAG, `setFocusMode is called`);
        let isSupported = this.session?.isFocusModeSupported(focusMode);
        Logger.info(TAG, `setFocusMode isSupported: ${isSupported}`);
        // 设置对焦模式
        if (!isSupported) {
            return;
        }
        this.session?.setFocusMode(focusMode);
    }

    /**
     * 释放会话及其相关参数
     */
    async releaseCamera(): Promise<void> {
        Logger.info(TAG, 'releaseCamera is called');
        try {
            await this.previewOutput?.release();
            await this.previewOutput1?.release()
        } catch (error) {
            let err = error as BusinessError;
            Logger.error(TAG, `previewOutput release fail: error: ${JSON.stringify(err)}`);
        } finally {
            this.previewOutput = undefined;
            this.previewOutput1 = undefined
        }
        try {
            await this.photoOutput?.release();
        } catch (error) {
            let err = error as BusinessError;
            Logger.error(TAG, `photoOutput release fail: error: ${JSON.stringify(err)}`);
        } finally {
            this.photoOutput = undefined;
        }
        try {
            await this.cameraInput?.close();
        } catch (error) {
            let err = error as BusinessError;
            Logger.error(TAG, `cameraInput close fail: error: ${JSON.stringify(err)}`);
        } finally {
            this.cameraInput = undefined;
        }
        try {
            await this.avRecorder?.release();
        } catch (error) {
            let err = error as BusinessError;
            Logger.error(TAG, `avRecorder release fail: error: ${JSON.stringify(err)}`);
        } finally {
            this.avRecorder = undefined;
        }

        try {
            await this.videoOutput?.release();
        } catch (error) {
            let err = error as BusinessError;
            Logger.error(TAG, `videoOutput release fail: error: ${JSON.stringify(err)}`);
        } finally {
            this.videoOutput = undefined;
        }

        try {
            await this.session?.release();
        } catch (error) {
            let err = error as BusinessError;
            Logger.error(TAG, `captureSession release fail: error: ${JSON.stringify(err)}`);
        } finally {
            this.session = undefined;
        }

        this.imageAnalysisBuilder?.finish()

        Logger.info(TAG, 'releaseCamera success');
    }

    async getEffectivPreviewSize(): Promise<PreviewSize> {
        let size = this.previewOutput?.getActiveProfile().size

        let previewSize = new PreviewSize(0.0, 0.0);

        if (!size) {
            return previewSize
        }

        if (size.width / size.height != CameraUtils.getPreconfigRatioNum(this._aspectRatio)) {
            await this.initCamera()
            size = this.previewOutput?.getActiveProfile().size
        }

        let cameraOrentation = this.cameraDevice?.cameraOrientation
        if (size != undefined) {
            if (cameraOrentation === 90 || cameraOrentation === 270) {
                previewSize = new PreviewSize(size.height + 0.01, size.width + 0.01)
            } else {
                previewSize = new PreviewSize(size.width + 0.01, size.height + 0.01)
            }
        }
        return previewSize
    }

    /**
     * 以指定参数触发一次拍照
     */
    async takePhoto(): Promise<void> {
        Logger.info(TAG, 'takePicture start');
        let photoSettings: camera.PhotoCaptureSetting = {
            mirror: this._sensor === 'FRONT' ? this._mirrorFrontCamera : false
        };

        if (this._exifPreferences.getSaveGPSLocation()) {
            try {
                let location: geoLocationManager.Location = await geoLocationManager.getCurrentLocation()
                photoSettings.location = location
                Logger.info(TAG, `takePicture photoSettings.location = { latitude: ${photoSettings.location.latitude},
                longitude: ${photoSettings.location.longitude}, altitude: ${photoSettings.location.altitude}}`);
            } catch (e) {
                Logger.info(TAG, `getCurrentLocation call Failed! error: ${(e as BusinessError).code}`);
            }
        }
        await this.photoOutput?.capture(photoSettings);
        Logger.info(TAG, 'takePicture end');
    }

    /**
     * 监听拍照事件
     */
    photoOutputCallBack(): void {
        try {
            // 监听拍照开始
            this.photoOutput!!.on('captureStartWithInfo',
                (err: BusinessError, captureStartInfo: camera.CaptureStartInfo): void => {
                    Logger.info(TAG,
                        `photoOutputCallBack captureStartWithInfo success: ${JSON.stringify(captureStartInfo)}`);
                });
            // 监听拍照帧输出捕获
            this.photoOutput!!.on('frameShutter',
                (err: BusinessError, frameShutterInfo: camera.FrameShutterInfo): void => {
                    Logger.info(TAG, `photoOutputCallBack frameShutter captureId:
          ${frameShutterInfo.captureId}, timestamp: ${frameShutterInfo.timestamp}`);
                });
            // 监听拍照结束
            this.photoOutput!!.on('captureEnd', (err: BusinessError, captureEndInfo: camera.CaptureEndInfo): void => {
                Logger.info(TAG, `photoOutputCallBack captureEnd captureId:
          ${captureEndInfo.captureId}, frameCount: ${captureEndInfo.frameCount}`);
            });
            // 监听拍照异常
            this.photoOutput!!.on('error', (data: BusinessError): void => {
                Logger.info(TAG, `photoOutPut data: ${JSON.stringify(data)}`);
            });
            this.photoOutput!!.on('photoAvailable', (err: BusinessError, photo: camera.Photo) => {
                Logger.info(TAG, 'photoAvailable begin');
                if (photo === undefined) {
                    Logger.error(TAG, 'photo is undefined');
                    return;
                }
                this._handlePhotoCb(photo);
            });
        } catch (err) {
            Logger.error(TAG, 'photoOutputCallBack error');
        }
    }

    async saveCameraPhoto(path: string, photo: camera.Photo, result: Result<boolean>) {
        Logger.info(TAG, 'saveCameraPhoto');
        try {
            let imageObj = photo.main;
            let component = await imageObj.getComponent(image.ComponentType.JPEG)

            Logger.info(TAG, 'getComponent start');
            if (component === undefined) {
                Logger.error(TAG, 'getComponent failed');
                result.success(false)
                return;
            }

            let buffer: ArrayBuffer;
            if (component.byteBuffer) {
                buffer = component.byteBuffer;
            } else {
                Logger.error(TAG, 'byteBuffer is null');
                result.success(false)
                return;
            }

            let packOpts: image.PackingOption = { format: "image/jpeg", quality: 98 };
            let file = fileIo.openSync(path, fileIo.OpenMode.CREATE | fileIo.OpenMode.READ_WRITE);
            const imagePackerApi: image.ImagePacker = image.createImagePacker();
            let pm = await image.createImageSource(buffer).createPixelMap()
            let pm1 = await effectKit.createEffect(pm).setColorMatrix(this._colorMatrix).getEffectPixelMap()

            imagePackerApi.packToFile(pm1, file.fd, packOpts).then(() => {
                Logger.info(TAG, 'Succeeded in packing the image to file.');
                result.success(true)
            }).catch((error: BusinessError) => {
                Logger.error(`Failed to pack the image to file.code ${error.code},message is ${error.message}`);
                result.success(false)
            })
            imageObj.release();
            Logger.info(TAG, 'apply saveCameraPhoto successfully');
        } catch (err) {
            let error = err as BusinessError
            Logger.error(TAG, `apply saveCameraPhoto failed with error: ${error.code}, ${error.message}`);
            result.success(false)
        }
    }

    setFocusPoint(previewSize: PreviewSize, x: number, y: number) {
        this.session?.setFocusPoint({ x: y / previewSize.getHeight(), y: 1 - x / previewSize.getWidth() })
        try {
            sensor.once(sensor.SensorId.ORIENTATION, (data: sensor.OrientationResponse) => {
                this.setFocusMode(camera.FocusMode.FOCUS_MODE_CONTINUOUS_AUTO)
            });
        } catch (error) {
            let e: BusinessError = error as BusinessError;
            Logger.error(`Failed to invoke once. Code: ${e.code}, message: ${e.message}`);
        }
    }

    /**
     * 设置曝光补偿
     * @param brightness
     */
    setExposureBias(brightness: number): void {
        Logger.debug(TAG, `setCorrection is called`);
        this.session?.setExposureBias(brightness)
    }

    getMaxZoom(): number {
        let zoomRatios = this.session?.getZoomRatioRange()
        if (zoomRatios == undefined) {
            return 0
        }

        let maxZoom = zoomRatios[0]
        for (let zr of zoomRatios) {
            maxZoom = maxZoom > zr ? maxZoom : zr
        }
        return maxZoom
    }

    /**
     * 获取支持的所有分辨率
     *
     * @returns
     */
    getAllPriveiwSize(): PreviewSize[] {
        let psList: Array<PreviewSize> = []
        for (let pf of this.previewProfilesArray!!) {
            psList.push(new PreviewSize(pf.size.width + 0.01, pf.size.height + 0.01))
        }
        return psList
    }

    public set enableImageStream(value: boolean) {
        this._enableImageStream = value
    }

    public get enableImageStream(): boolean {
        return this._enableImageStream
    }

    public set captureMode(value: string) {
        this._captureMode = value
    }

    public get captureMode(): string {
        return this._captureMode
    }

    public set sensor(value: string) {
        this._sensor = value
    }

    public get sensor(): string {
        return this._sensor
    }

    public set aspectRatio(value: string) {
        this._aspectRatio = value
    }

    public get aspectRatio(): string {
        return this._aspectRatio
    }

    public set handlePhotoCb(value: (photo: camera.Photo) => void) {
        this._handlePhotoCb = value
    }

    public set mirrorFrontCamera(value: boolean) {
        this._mirrorFrontCamera = value
    }

    public set videoPath(value: string) {
        this._videoPath = value
    }

    public set enableAudioRecording(value: boolean) {
        this._enableAudioRecording = value
    }

    public set exifPreferences(value: ExifPreferences) {
        this._exifPreferences = value
    }

    public set colorMatrix(value: Array<number>) {
        this._colorMatrix = value
    }

    public get colorMatrix(): Array<number> {
        return this._colorMatrix
    }

    public set imageAnalysisBuilder(value: ImageAnalysisBuilder | undefined) {
        this._imageAnalysisBuilder = value
    }

    public get imageAnalysisBuilder(): ImageAnalysisBuilder | undefined {
        return this._imageAnalysisBuilder
    }
}