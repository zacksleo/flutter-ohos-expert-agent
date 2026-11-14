# 真机验证协议

> 服务于阶段 4c。执行者是 `scripts/verify_device.mjs` + `device-verifier` 子智能体。
> 本文说明**为什么这么验**、**判失败的边界在哪**、以及**怎么留证让第三方能复核**。

---

## 0. 一句话原则

**编译通过不等于功能可用。** 本协议存在的唯一目的，是把"编得过但真机不可用"从不可见变成可拦截。

Flutter 鸿蒙迁移里最贵的返工，几乎都来自这一句被跳过。

---

## 1. 四类失败各自的观测手段

这四类问题**互不重叠**，少一个手段就有一类看不见：

| 失败类型 | 典型现象 | 只能靠什么发现 | 为什么其他手段无效 |
|---|---|---|---|
| 启动即崩溃 | 点开闪退 / 停在启动页 | 进程存活检查（冷启后 5s 查 pid） | 截图可能拍到启动画面，看起来"有内容" |
| 桥接未注册 | 按钮没反应 | **hilog 抓 `MissingPluginException`** | Dart 侧常把它 catch 掉，UI 完全不报错 |
| 桥接语义错 | 功能"能用但不对" | 逐方法真机裁决（R10） | 编译通过、日志干净、UI 有反应 |
| 视图未挂载 | 白屏 | 控件树里有没有 `XComponent` | 截图可能截到系统状态栏，看着不像白屏 |

---

## 2. 判定链条与失败口径

### 2.1 安装与冷启

```bash
hdc install -r <signed.hap>
hdc shell aa start -b <bundleName> -a EntryAbility
sleep 5
hdc shell pidof <bundleName>      # 必须返回 pid
```

**为什么等 5 秒**：引擎初始化+首帧渲染需要时间，立刻查必然还在，查不出"启动后崩"。5s 是实测够用的值。

**为什么用 `aa start` 而不是 `hdc shell aa start ... && echo ok`**：`aa start` 的返回值只代表"启动指令被接受"，不代表应用进程起来了。必须靠 `pidof` 二次确认。

### 2.2 日志免疫（最重要的一条）

```bash
hdc shell hilog -r                                    # 清缓冲，避免读到上一轮残留
# ...启动应用...
hdc shell hilog -x                                    # 导出全量，再按 bundleName 过滤
```

**★ 为什么是 `hilog -x` 全量而不是 `-T Flutter`**（实测纠正，详见 pitfall P-11）：
hilog tag 是 `A0000X/<bundleName>/<component>` 三段式，Dart 侧 `print` 落在
`A00000/<bundle>/XComFlutterOHOS_Native`，引擎日志才落在 `Flutter` 段。
`-T Flutter` 只匹配第二段，**一条 Dart print 都抓不到**——
"日志为空"最常见的原因不是用例没跑，而是过滤方式错了。
正确做法：全量导出后按 bundleName 过滤（从 `AppScope/app.json5` 读；是 json5，用正则取值）。

**致命模式（命中即判失败，不论 UI 表现）**：

| 模式 | 含义 | 为什么必须是 fatal |
|---|---|---|
| `MissingPluginException` | 鸿蒙侧没注册 Plugin | 功能必然不可用；Dart 常 catch 掉，UI 无感 |
| `ChannelError` / `PlatformException` | 桥接方法抛错 | 多半是 `call.argument` 参数类型不符 |
| `TypeError` / `Cannot read property` | 访问 undefined 成员 | 后续行为不可预测，不会自愈 |
| `jscrash` / `JsError` | JS 引擎崩溃 | 同上 |
| `AppFreeze` | 主线程阻塞超时 | 最终会被系统杀，只是暂时没杀 |

**非致命（记录但不判失败）**：

| 模式 | 为什么不判失败 |
|---|---|
| `ReferenceError` | 可能来自三方库非致命路径，需人工看上下文 |
| 权限被拒 | 功能是否失败取决于有没有做降级处理 |

> **这一条最容易在验收时被妥协。** 常见说法是"UI 都正常，这个日志只是警告"。
> 但 `MissingPluginException` 之后 Dart 往往已经 `catch` 并静默降级，
> 用户看到的正是"按钮没反应"——**日志是唯一证据**。放过它等于给了假的验证通过。

**清理缓冲的必要性**：`hilog` 是环形缓冲，不清空会读到上一次运行甚至其他应用的残留，
导致"明明修好了却还报错"的假失败。

### 2.3 控件树与白屏

```bash
hdc shell uitest dumpLayout -p /data/local/tmp/layout.json
hdc shell cat /data/local/tmp/layout.json
```

**判定标准**：树里必须出现 `XComponent`。

`XComponent` 是 Flutter 自绘层的宿主节点。没有它 = Flutter 引擎没挂载 = 页面是白屏。

**为什么不用截图判白屏**：截图可能截到系统状态栏、导航条，看起来"有内容"；
而 `uitest dumpLayout` 能穿透 Flutter 自绘层拿到语义节点（实测 51 个节点），是可靠的结构证据。

**实测已知**：在一个正常运行的 Flutter 鸿蒙应用上，`uitest dumpLayout` 能取到
`XComponent → root → View → View → View → View → Header / Text / Text / Button` 结构。
这个层级是判断"引擎挂上了但页面没渲染"还是"引擎都没起来"的依据。

### 2.4 签名材料一致性（SPKI）

想验证 `.p12` 与 `.cer` 是否配套，**要比 SPKI（Subject Public Key Info）公钥，不能比证书指纹**：同一对密钥派生出的自签名证书与 CA 签发证书，公钥必然一致，指纹必然不同。

**但只做到"比 SPKI"还不够——有两个更深的坑，都是实测踩出来的。**

#### 坑 1：`.cer` 是整条链，不是一张证书

AGC 下载的 `.cer` 实测包含 **3 张证书**：

```
[0] CN=Huawei CBG Root CA G2                      ← 根
[1] CN=Huawei CBG Developer Relations CA G2       ← 中间
[2] CN=杭州鸿安…(1548827790105671745), Development ← 叶子，这张才由 p12 那把密钥派生
```

而 `openssl x509 -in file.cer -pubkey` **只读第一张**（根 CA）。于是"p12 的公钥"被拿去和"根 CA 的公钥"比 —— 恒不相等，在一个**完全合法的签名配置**上误报"签名材料不配套，装机会失败"，把人赶去重新申请签名材料。真正有问题的是比对代码。

**这个错的隐蔽之处**：9 个 `.cer` 算出来的 SPKI 全都一样（`9c7731c3…`，都是同一个根 CA 的公钥），非常容易被误读成"同密钥派生所以必然一致"，从而以为判据得到了验证。**实际上那 9 个值相同只是因为它们读的是同一张根 CA，与 p12 毫无关系。**

正确做法：先把链拆开，再逐张比。

```bash
# 拆链（cer 可能是 PEM 拼装，也可能是 PKCS#7）
openssl crl2pkcs7 -nocrl -certfile x.cer | openssl pkcs7 -print_certs -out chain.pem

# 逐张算 SPKI，与 p12 侧比对
csplit -s -z -f /tmp/c- chain.pem '/BEGIN CERTIFICATE/' '{*}'
for c in /tmp/c-*; do openssl x509 -in "$c" -pubkey -noout -outform DER | shasum -a 256; done
```

判定：**只要链里有任意一张的 SPKI 与 p12 一致，就是配套**（并记录匹配到哪一张的 subject，便于人工复核）。

#### 坑 2：判据本身要用"不同密钥的 CA"验证

如果只用本机现有证书测，很可能 CA 与叶子恰好同钥，两种实现都"通过"，缺陷被掩盖。**必须构造一个 CA 密钥 ≠ 开发者密钥的最小样例**（自签 CA 签一张由另一把 key 生成的 CSR），才能复现"只读第一张必然误报"。

#### 结论与纪律

- 比 SPKI 而非指纹 —— 这是必要条件，不是充分条件。
- **比链内全部证书的所有 SPKI，而不是第一张。**
- 没有 p12 密码时本项必须报 `skip`，**不许报 `pass`**。没验就是没验。
- 报告里要写清"链长 N 张、逐张 SPKI 前 8 位、匹配到哪一张"，让读报告的人能自己判断。

---

## 3. L2 映射的真机裁决（R10 兜底）

阶段 3 里标 `confidence: medium` 的每条映射，**必须**在真机验一次。

### 为什么不能只靠"编得过"

L2 的定义就是"语义近似，行为有差异"。这类差异**在编译期完全无信号**。
典型例子（光源控制）：

```
Android FlashMode.CLOSE=0 / OPEN=1 / AUTO=2 / ALWAYS_OPEN=3
鸿蒙   TorchMode.OFF=0   / ON=1   / AUTO=2
鸿蒙   FlashMode.CLOSE=0 / OPEN=1 / AUTO=2 / ALWAYS_OPEN=3
```

数值看起来能对上（都是 1），但语义不同：一个是"手电筒常亮"，一个是"拍照瞬间闪光"。
按数值映射得到的是"编译通过、行为荒谬"的实现——相机不亮、手电也不亮。

### 裁决流程

1. 从 `bridge-manifest.json` 取 `level === 'L2'` 的方法清单
2. 每个方法找到 UI 触发点；找不到就写 debug 探针页
3. 真机执行，对照 `note` 里写的预期差异
4. 实际行为不符 → 记录实际行为，回阶段 3 修映射或降为 L3

**探针只挂在 debug 变体**，不污染 release 产物。

### 裁决结果的三态

| 结果 | 含义 | 后续 |
|---|---|---|
| 通过 | 实际行为在可接受范围内 | 可把 confidence 提升为 `high`（需记录裁决证据） |
| 部分通过 | 主路径可用，边界行为不同 | 保留 `medium`，在 note 里补上实际差异 |
| 不通过 | 行为不可接受 | 降为 L3，走降级方案 |

---

## 4. 留证格式

每个功能点一份证据，**必须能被第三方逐条复核**：

```json
{
  "capability": "getPlatformVersion",
  "verdict": "pass | fail | partial | skip",
  "evidence": {
    "screenshot": "verify/getPlatformVersion.jpeg",
    "hilog": "verify/getPlatformVersion.log",
    "layout": "verify/getPlatformVersion.layout.json",
    "command": "hdc shell ...",
    "timestamp": "2026-11-02T12:00:00Z"
  },
  "attribution": "bridge-registration | bridge-semantics | permission | kit-unsupported | env | business"
}
```

`attribution` 字段是归因，交给对应角色处理。**没有归因的失败项等于没处理。**

---

## 5. 归因分类表

失败本身信息量低，归因才有用。

| 现象 | 归因 | 交给谁 |
|---|---|---|
| `MissingPluginException` | `bridge-registration` | 回阶段 3（查 pubspec ohos 段 / index.ets 导出 / 主工程依赖 三处） |
| `ChannelError` / `ClassCastException` | `bridge-semantics` | 回阶段 3（`call.argument` 参数类型） |
| 生成代码里的 `TypeError` | `bridge-semantics` | 回阶段 3 |
| 权限被拒 | `permission` | 补 `module.json5` + 运行时申请 |
| **MethodChannel/EventChannel 调用静默挂起（无异常无日志）** | `permission`（先查）→ `bridge-semantics` | **先查宿主 `module.json5` 权限声明**：system_grant 权限也必须写入 `requestPermissions` 才授予（P-19）；connection 系 API 需 `GET_NETWORK_INFO`（P-20）。声明补齐后仍挂起才是插件缺陷（async onMethodCall 无 try/catch 的 P-18 变体） |
| **V7 报"控件树不含 XComponent / Flutter 视图未挂载"** | `harness`（先查）→ `embedding` | **先查 E2E 用例是否切换了前台**：`launchUrl` 真跳浏览器、`openAppSettings` 拉起设置页都会把宿主退到后台，uitest dumpLayout 抓到的是别的窗口。把用例换成不切前台的等价负向调用，或在校验前把宿主重新拉回前台；确认前台正确后再判嵌入层问题 |
| 控件树无 `XComponent` | 环境/结构 | 查 ability 结构（混合开发需 `FlutterEntry`+`FlutterView`+`FlutterPage` 三件套） |
| 安装失败且 SPKI 不一致 | 环境（签名） | 重新生成签名，**不是代码问题** |
| `AppFreeze` | `bridge-semantics` | 回阶段 3（ArkTS 侧同步重活改异步） |
| 某导航页不可达，当前页正常 | `business` | 业务侧问题，非迁移缺陷 |

**区分"语义错"与"能力不支持"**：查 `bridge-manifest.json` 的 `level`。L2=语义要修，L3=能力不存在要降级。
两者表现可能一样（都"不好用"），但处理方式完全不同。

---

## 6. 环境侧硬约束

| 约束 | 说明 |
|---|---|
| ohos-3.22+ 必须 ARM 模拟器 | X86 模拟器不可用；本机 arm64 / API 26 符合 |
| X86 上闪退的临时绕过 | 删 FAB，或经 `ohos/entry/src/main/resources/rawfile/buildinfo.json5` 关 `enable_impeller` |
| 改 `deviceTypes` 后必须卸载重装 | 平板适配加 `tablet` 时，不重装不生效 |
| `hdc` 位置 | `$SDK/<api>/toolchains/hdc`，不在 PATH 里时需显式指定 |
| 多设备下的 `hdc` | `hdc list targets -v` 若含 Offline/USB 设备，命令必须 `-t <connect-key>` 显式指定，否则报 `need connect-key?` 或传输挂起 |
| 覆盖安装失败 `9568289` | 声明了 user_grant 权限的工程不要用 `install -r`：`grant request permissions failed`。先 `uninstall <bundle>` 再 `install`（全新安装成功后重新取 tokenId 做 atm 预授权） |
| 模拟器 user_grant 权限无人值守预授权 | `atm perm -g -i <tokenId> -p <perm>`；tokenId 从 `bm dump -n <bundle>` 取 |
| system_grant 权限不会自动生效 | 必须写入 `module.json5` 的 `requestPermissions`（P-19），声明即授予 |

---

## 7. 不许做的事

- 把 `skip` 说成 `pass`（skip = 没测）
- 因为"UI 正常"忽略 hilog 的 fatal 命中
- 用截图作为"功能可用"的证据（只能证明画面渲染了）
- 先改代码再验证（顺序反了就没有基线，无法判断是修好了还是碰巧）
- 在 `device-verifier` 里自己修代码（它只观测和归因）

---

## 8. 标准负向用例模板（API 级验证必备）

> 依据（第二轮对照实测，fp_compare2，2026-11-08）：25 条用例里**正向 happy-path 全绿**，
> 4 个真缺陷全部由负向用例与生命周期边界用例暴露。
> 只测正向对 Pigeon 类插件几乎没有鉴别力。以下两条模板在编排 API 级用例时**必选**，
> 不是可选的加分项。

### 模板 A · dispose 后调用（生命周期边界）

**验证目标**：资源释放后，后续调用必须报错，不允许静默成功。

```dart
// PASS = 抛错（任何类型），FAIL = 正常返回（假成功）或挂起
final c = controller; // 前置用例初始化成功的控制器
await c.dispose();
try {
  await c.play().timeout(const Duration(seconds: 3));
  throw StateError('dispose 后 play() 竟然成功 —— 原生资源未真正释放');
} on TimeoutException {
  throw StateError('dispose 后 play() 静默挂起（3s 无返回）');
} catch (e) {
  return 'dispose 完成；dispose 后 play() 按预期报错';
}
```

**为什么判"报错"而不是"返回成功"**：官方平台侧对已释放资源的调用抛错
（Android：`IllegalStateException`），且官方 Dart 层没有 disposed 保护——
平台侧的错误回传是唯一防线。吞错回成功 = 调用方无法感知资源已释放（P-17）。

**判据校准警告**：编写本用例时**先核对官方 Dart 层语义**再写断言。
实测踩过一次反例：官方 `video_player` 的 `dispose()` 不重置 Dart 侧 `value`
（isInitialized 保持 true 是官方行为），按直觉断言"isInitialized 变 false"会误报。
判据来源必须是官方源码，不能是直觉。

### 模板 B · 负向数据源（错误路径）

**验证目标**：不存在的资源必须**快速**报错；挂起 = FAIL（按四态铁律，
静默挂起记 FAIL 不记 SKIP）。

```dart
// PASS = 抛 PlatformException / 显式错误；FAIL = 假成功或静默挂起
final bad = VideoPlayerController.asset('assets/definitely-not-exist.mp4');
try {
  await bad.initialize().timeout(const Duration(seconds: 6));
  throw StateError('不存在的 asset 竟然初始化成功 —— 假成功');
} on TimeoutException {
  throw StateError('静默挂起（6s 无返回）—— 错误未沿回传路径送达');
} catch (_) {
  await bad.dispose().catchError((_) {});
  return '按预期失败（不存在的数据源未被当成成功）';
}
```

实测样本（P-18）：原生侧资源打开失败后错误未走 `wrapError → reply.reply` 回传，
Dart 侧 await 永不完成，10s 超时——正向用例永远发现不了这条路径。

### 通用编写纪律

1. 超时不是 SKIP 信号：`TimeoutException` 在负向用例里 = FAIL（静默挂起）。
2. 四态口径不变：PASS / FAIL / UNSUPPORTED（显式声明）/ SKIP（写明原因）。
3. 每条负向用例都要能在**官方实现语义**里找到对应的预期行为出处，
   写进用例注释——修判据时先修出处，不许为了让测试变绿而放宽断言。


## 9. `[E2E]` 负向用例的输出规范（V6 / V9 职责边界）

负向用例允许、也应当在 detail 里写出捕获到的异常名（例如
`MissingPluginException（未挂起）`、`ACTIVITY_NOT_FOUND`），作为「错误路径确实
回传了」的人读证据。这些文本**不是运行时故障**：

- V9 解析 `[E2E]` 行的四态标签，决定该用例是 PASS 还是 FAIL；
- V6 的免疫模式匹配只作用于**非 `[E2E]`** 的运行时日志行
  （`filterImmuneLogLines` 负责剔除）。

因此不要为了让 V6 变绿而删掉负向用例的异常文本，也不要放宽 L1/L2 的正则——
那会让真实未注册插件漏报。若 V6 报 fatal 且上下文是 `[E2E]` 行，
按 P-23 判为假阳性；若来自引擎/Dart 日志行，则是真缺陷。


## 10. EventChannel 四态口径与「V1–V9 全绿」的正确读法

### 10.1 无首事件的三种归因，不许混为一谈

| 形态 | 平台是否显式声明 | 有无同步替代 API | 判定 |
|---|---|---|---|
| 状态变化流不补发初值（battery_plus `onBatteryStateChanged`） | 官方语义本就不补发 | 有 `batteryState` | PASS（设计如此，见第 6 轮证据链） |
| 采样流无事件且平台回传 `NOT_AVAILABLE` | 是 | 通常无 | UNSUPPORTED |
| 采样流无事件、无 error、同族通道却有数据 | 否 | 无 | **FAIL（SILENT-HANG）** |

判别顺序固定：**先交叉验证同族通道 → 再看有没有显式 error → 最后才允许谈"平台不支持"**。
Dart 侧自己抛的 `UnsupportedError` 不算平台证据；V9 的
`findAmbiguousUnsupported` 会把缺证据的 `UNSUPPORTED` 行拉红（P-24）。

### 10.2 用例写法（把超时锁死成 FAIL）

```dart
// 错：throw UnsupportedError('3s 内无事件') → 被记成 UNSUPPORTED
// 对：
on TimeoutException {
  throw SilentHangError('$name: listen 后 3s 内既无事件也无 EventChannel.error '
      '回传；平台无该硬件时插件仍应显式声明 not support，静默不回复按缺陷计');
}
```

`UNSUPPORTED` 的合法证据只有两类：结构化 `reason=` 约定码，或 detail 里
平台回传的 `PlatformException(<不支持码>)` / `result.error(...)`。

### 10.3 V1–V9 全绿不是唯一成功口径

对照测试的目的是**暴露缺陷**，不是刷绿。存在真实缺陷时：

- **V9 fail 是正确行为**：用例是功能可用性的直接证据，有 FAIL 就拉红；
  疑似伪装 UNSUPPORTED 同样拉红。把 V9 改成恒绿等于自证。
- **V6 fail 要分真假**：`[E2E]` 行导致的按 P-23 判假阳性；来自引擎/Dart
  运行时日志的 `PlatformException` 是真缺陷，必须保留并与用例归因交叉核对。
  第 7 轮 V6 命中的 `PlatformException(error, Permission denied.)`
  与 SB-02 的 `system` 返回 null 同源，不是误报。
- **报告必须写清 V6/V9 各自 fail 的归因**，不能只报"校验未全绿"。

### 10.4 两步归因模板（第 7 轮 SB-02 实例）

1. **先排除宿主工程**：查 `module.json5` 的 `requestPermissions`。
   fp_compare7 已声明 INTERNET / GET_NETWORK_INFO / GET_BUNDLE_INFO /
   CAMERA / MICROPHONE / APPROXIMATELY_LOCATION；读系统亮度需要的是系统级
   settings 权限，第三方应用声明也拿不到 —— 不是 P-19 那种"漏声明"情形。
2. **再读插件实现**：`ScreenBrightnessOhosPlugin.ets` 在
   `onAttachedToEngine` 里对 `getSystemScreenBrightness()` 只做 `catch → Log.e`，
   字段保持 `undefined`；`handleGetSystemScreenBrightnessMethodCall` 又不做
   null 检查直接 `result.success(undefined)`，Dart 侧才抛 `PlatformException(-9)`。
   同文件 `canChangeSystemBrightness` 明确 `result.success(false)`，
   说明作者已知无系统亮度权限，却没让 `system` 走显式不支持路径。
   → **归因为插件错误路径缺陷**（吞初始化异常 + 成功路径返回 null + 无 not-support 码），
   而不是宿主配置或平台能力缺失。


## 11. 接线与存储类用例的两条标准模板

### 模板 C · 键值存储 `readAll` 键名往返（P-29）

**验证目标**：`readAll()` 返回的键必须与写入键**逐字相等**。
只用 `isNotEmpty` / `length` 会漏掉「键名被截断」这一类原生侧反解错误。

```dart
// 关键：业务 key 必须包含分隔符（下划线），否则 split('_')[1] 的缺陷不会暴露
const k = 'e2e_r8_k2';
await storage.write(key: k, value: 'v2');
final has = await storage.containsKey(key: k);
final all = await storage.readAll();
if (!has || !all.containsKey(k)) {
  throw StateError('containsKey=$has readAll.keys=${all.keys.toList()}');
}
```

对照组要同时具备：`read(key)` 单条读正常（证明存储/加解密链路没问题）、
`deleteAll` 后 `readAll` 为空（证明不是整体读不到）。三者齐全才能把
问题锁定在**键名还原**而不是存储本身。fp_compare8 FS-02 实测 FAIL：
`containsKey=true readAll.keys=[e2e]`。

### 模板 D · 联邦插件配套版本负向对照（P-30）

**验证目标**：确认所选主包版本的方法名与原生 `onMethodCall` 的 `case` 一致，
且旧版方法名走的是显式拒绝而不是静默接受。

```dart
// 接线前：从 ArkTS 的 case '<name>' 反查主包版本，记录版本来源
// 用例：故意调用上一代方法名，期望 notImplemented
try {
  await const MethodChannel('com.llfbandit.app_links/messages')
      .invokeMethod<String?>('getInitialAppLink');
  return '旧版方法名被接受（契约未变更，需复核）';
} on MissingPluginException {
  return 'notImplemented（方法契约已分代，通道名相同但方法名不同）';
}
```

判定纪律：**通道名对齐 ≠ 契约对齐**。通道名是传输层地址，
方法名才是接口契约；按通道名做静态差集的工具对这类错配天然免疫。
`README` 与 `example/pubspec.yaml` 给出的配套版本冲突时，
一律以 ArkTS 的 `case` 为准，不要用 example 里的旧值，也不要无脑取 latest。

### 接线纪律：裁剪只作用于包根

vendor / 接线时按目录名忽略 `test/` / `example/` 的规则必须限定在**包根层级**。
`lib/` 下的任何目录都属于公开源码树，`dart analyze` 不会替你发现被裁掉的
相对 `import` / `part` 目标——只有 `flutter build` 会报。
构建前用 `build.mjs` S2b 的 `findMissingRelativeDartImports` 预检一次，
比在 S4 编译错误里翻 4 条重复报错便宜得多。

---

## 12. 第九轮：交互式授权的两步归因、用例自证、权限前置

### 两步归因：超时 ≠ 结论

「需要用户点击系统弹窗」的 API 在无人值守环境下会超时。按四态铁律它先记
`FAIL / HANG`（不许伪装成 `UNSUPPORTED`，也不许直接判 `SKIP` 了事），
但**这不是最终结论**。fp_compare9 的实测顺序：

1. **第一步归因**：超时后立刻 `uitest dumpLayout`，确认前台是不是
   `Dialog` 且带「允许／禁止」按钮。run1 看到两个叠加的
   `允许"fp_compare"保存 1 张图片？` —— 一次调用一个，说明没有并发去重。
2. **排除通道死亡**：安排一条**不进弹窗**的负向对照（SG-05 走
   `fs.accessSync` 前置拒绝），它 0ms 显式返回，证明通道与回复链是活的。
3. **第二步归因**：补自动化放行后**重跑同一套用例**。run2 点击器放行 2 次，
   SG-01 从 `HANG` 变成 1171ms `PASS`（真实 `savedUri`），
   而 SG-02 从「被遮住的 HANG」暴露成 `FAIL`：**空字节竟保存成功**。

> 如果只做到第一步就写报告，会漏掉 P-34；如果把超时判 `SKIP`，
> 连 SG-01 的真实能力都测不到。**交互式授权类用例必须做到第二步。**

### 模板 E · 交互式授权三件套（有效载荷 / 非法载荷 / 不进弹窗对照）

```dart
// ① 有效载荷：放行后必须拿到显式结果与真实资源标识
final ok = await api.save(validPng, fileName: 'e2e.png');
if (!ok.isSuccess && (ok.errorMessage == null || ok.errorMessage!.isEmpty)) {
  throw StateError('失败却没给 errorMessage（信息不足）');
}
// ② 非法载荷：授权放行后仍必须被拒绝（校验要前移到弹窗之前）
final empty = await api.save(Uint8List(0), fileName: 'e2e_empty.png');
if (empty.isSuccess) throw StateError('空字节竟然保存成功（假成功）');
// ③ 不进弹窗的对照：证明通道活着、错误能回传
final missing = await api.saveFile('/data/local/tmp/__no_such__.png');
if (missing.isSuccess) throw StateError('不存在的文件竟保存成功');
```

三者缺一不可：只有 ① 会漏掉非法输入；只有 ② 会把「通道整体挂了」
误判成「输入校验缺陷」；③ 是归因的分界点。超时给 25s（弹窗放行要留余量），
对照用例给 10s 即可 —— 对照不应该慢。

### 自动放行弹窗的纪律

```text
uitest dumpLayout -p <固定路径> → 解析出 text=='允许' 的 Button.bounds
→ 取 bounds 中心 → uitest uiInput click <x> <y>
```

- 坐标**从 bounds 算**，不要写死屏幕坐标；
- 轮询间隔 ≤ 1s，覆盖整个用例窗口（含 verify_device 重启 app 触发的第二轮）；
- 记录点击次数与时间戳，它本身就是「弹窗叠加」的量化证据
  （run2：2 次，间隔 1.6s，与 SG-01/SG-02 一一对应）；
- 放行器与 V7 的 `dumpLayout` 共用同一设备，先让放行器跑完再收尾，
  否则前台窗口残留弹窗会干扰控件树判读。

### 模板 F · 通道默认分支负向对照（P-31）

```dart
try {
  final r = await const MethodChannel('<channel>')
      .invokeMethod<dynamic>('__e2e_unknown__');
  if (r is Map && r['isSuccess'] == false) {
    // 这是「成功 reply + 业务失败对象」，不是 notImplemented
    return '未知方法被伪装成业务失败：${r['errorMessage']}（应返回 notImplemented）';
  }
  return '未知 method 返回 $r（需人工确认）';
} on MissingPluginException {
  return 'notImplemented（协议层显式拒绝）';
}
```

同工程找一个用 `result.notImplemented()` 的插件做正面对照
（fp_compare9 的 `advertising_id_flutter` AI-05），
否则「收到一个 Map」很容易被当成正常业务结果放过去。

### 模板 G · Future 必须求值，PASS 必须有断言（P-33）

```dart
// 错：final a = p.supportsMode(...); return '... $a ...';
//     → "Instance of 'Future<bool>'"，PASS 但没有验证任何东西
final dynamic a = await p.supportsMode(PreferredLaunchMode.platformDefault);
if (a is! bool) throw StateError('返回值不是 bool：$a');
return 'platformDefault=$a（已 await）';
```

`flutter analyze` 抓不到这个错误，字符串插值任何对象都合法。
现在 V9 会扫 PASS 行 detail 里的 `Instance of '...'`、`需人工确认`
等未求值信号并拉红（`findSuspectPassDetails`，`suspectPass` 字段）。
**用例自己承认「需人工确认」时，那条用例就不该判 PASS。**

### 权限前置：绿灯不等于覆盖（P-36）

接线前核对宿主 `module.json5` 是否声明了插件要用的 `user_grant` 权限，
取 `bm dump -n <bundle>` 的 `accessTokenId` 后
`atm perm -g -i <tokenId> -p <permission>` 预授权。
若能力 API 恒返回文档里的「权限缺失值」（如 OAID `null`），
说明只跑到了契约内分支，**必须补声明重跑**，
并加一条跨 API 一致性用例（id / 授权状态 / 限制状态不得自相矛盾）。

### 接线补充：`platforms:` 不许清成空映射（P-35）

裁剪 `default_package` 悬空引用后要检查 `platforms:` 是否还有平台声明；
主包自身没有 `ohos:` 块时（如 `url_launcher 6.3.2`），
全清会让 `pub get` 报 `Invalid "platforms" specification`。
**悬空引用是 warning，空映射是 fatal** —— 此时整体回退，
宁可保留几条警告，也不要为了「干净」把构建打断。

## 13. L5 端到端集成测试（真实工程，合成目录替代不了）

L1–L4 全绿仍漏过三个真实缺陷，共同特征都是「单测造的形状 ≠ 真实产物的形状」：

| 真实缺陷 | 合成单测为什么照不出 | 症状 |
| --- | --- | --- |
| `scan_project.mjs` 对 pub-cache 每个依赖包重复遍历目录 | 合成目录只有几个包 | 真实工程 263MB 时 scan 静默卡死 >60s（修复后 2.2s） |
| `search_ohos_adaptation.mjs` 读 `p.name`，triage 字段却是 `package` | 单测造的是 `{name:...}` | community 阶段在 10 个真实目标上恒得空数组，rc=2 假失败 |
| `run_pipeline.mjs` 退出码恒为 `accept?0:1`，而 `accept` 只有 eval 跑过才可能真 | 单测只测子脚本，没有「分段跑」这种编排形态 | 4 阶段全 pass、`failed:[]` 却 exit=1 |

**跑法（分段跑，先便宜后贵；`--offline` 让 community 不联网）**

```bash
SK="$SKILL_DIR/scripts"

# ① 最便宜：工具链 + 工程判定，10 秒内出结果
node "$SK/run_pipeline.mjs" --project <真实工程> --id <id> \
  --results /tmp/itest --only doctor,scan --keep-going

# ② 加 triage / community（真实工程 60–80 秒，依赖 pub get）
node "$SK/run_pipeline.mjs" --project <真实工程> --id <id> \
  --results /tmp/itest --only doctor,scan,triage,community --offline --keep-going

# ③ 加 patch + eval（此时 eval 真跑过，退出码才走 accept 分支）
node "$SK/run_pipeline.mjs" --project <真实工程> --id <id> \
  --results /tmp/itest --only doctor,scan,triage,community,patch,eval --offline --keep-going
```

**必须核对的四件事（缺一条这次集成测试就白跑）**

1. **退出码两个方向都对**：全过 → 0；`--flutter-bin /nonexistent` → 1 且 `failed:['doctor']`。只测正向等于没测。
2. **真实工程耗时**：scan 应在秒级；到分钟级先怀疑对 pub-cache 的重复遍历。
3. **检索目标数要与 triage 对得上**：community 目标 = T2 + T3 数量（T-PLAT 平台实现包不算）。数不对说明字段名或黑白名单写错。
4. **`missingArtifacts` 必须为空**：阶段 rc=0 但产物没落盘，比失败更隐蔽。

**跑完别只看 summary，要打开产物**：

```bash
node -e "console.log(require('/tmp/itest/pipeline.json').summary)"
node -e "const c=require('/tmp/itest/<id>/community-adaptation-search.json');
  console.log(c.results.map(r => r.plugin).join(', '))"
```

注意 `pipeline.json` 写在 `--results` 那一层，各阶段产物写在 `--results/<id>/` 下，不是同一目录。
