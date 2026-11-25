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
  // 清理必须带超时：create 阶段抛错的控制器，dispose() 可能永久挂起（P-130）。
  try {
    await bad.dispose().timeout(const Duration(seconds: 2));
  } catch (_) {}
  return '按预期失败（不存在的数据源未被当成成功）';
}
```

实测样本（P-18）：原生侧资源打开失败后错误未走 `wrapError → reply.reply` 回传，
Dart 侧 await 永不完成，10s 超时——正向用例永远发现不了这条路径。

**清理陷阱（P-130，video_player 2.14.1 实测）**：负向用例的 `catch` 块里如果直接
`await bad.dispose()` 而不加超时，可能把"错误已正确快速抛出"误判成外层超时。
根因在核心库：`initialize()` 里 `_playerId = await createWithOptions(...)` 抛异常时，
下一行 `_creatingCompleter!.complete(null)` 不执行，而 `dispose()` 会
`await _creatingCompleter!.future` 永久等待。判别：隔离跑单条错误用例时错误在几毫秒内
就返回，但整轮里的同一条却是 TIMEOUT——差异只在 `finally/ catch` 是否对 dispose 加了超时。
修法：探针侧 dispose 一律 `timeout(...)`；适配包侧按平台契约让 `create` 返回 playerId
并经 event channel 发 `error` 事件，而不是在 `create` 里 throw。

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


### 10.5 采样流探针的三条硬约束（P-88 / P-89 / P-93）

EventChannel 类探针最容易"假绿"。以下三条都是真机踩出来的，写探针时必须同时满足：

1. **先确认权限前置**。system_grant 权限要在宿主 `module.json5` 声明并重装；
   缺权限时 `sensors_plus` 的 EventChannel 直接 `Permission denied.`（P-88）。
   宿主清单没改就调 API，编译与安装都不会报错。
2. **错误要挂两条通路**。激活期错误走 `FlutterError.reportError`，
   `stream.onError` 收不到；只在 `onError` 里判失败，会把
   "权限被拒"记成 `OK events=0`（P-89）。做法：监听期间临时接管
   `FlutterError.onError`，结束后恢复原值，把捕获到的异常当失败抛出。
3. **多轮采样 + 数值类型**。`cast<double>()` 遇到整数元素直接抛
   `_TypeError`，而"时间戳恰为整数微秒"是概率事件（P-93）。
   单轮 2.5s 可能恰好不触发；探针应跑 3 轮以上，并在 ArkTS 侧
   保证所有数值元素都是 double（时间戳用 `+0.5` 再 `toInt()`）。

判失败的唯一口径：出现上述任一异常 → FAIL；三轮都拿到事件且无异常 → PASS；
三轮 0 事件且无任何错误 → 按 10.1 的 SILENT-HANG 处理。

### 10.6 平台分派类插件的"通道前"探针（P-94）

主包在调用 MethodChannel 之前先做平台分派时，通道探针会直接抛
`UnsupportedError`，看起来像"原生没实现"，其实是 Dart 层没放行。三步定位：

1. **看栈顶是否在主包 Dart**。异常栈第一帧落在
   `flutter_secure_storage.dart` / `open_filex.dart` 这类主包文件，
   且没有 `MissingPluginException`，就是 P-94，不是桥接问题。
2. **静态证据先行**。`node "$SKILL_DIR"/scripts/audit_adapter_surface.mjs --project <工程>`
   输出 `dartPlatformGuards>0` 即可判定；不要靠反复重装碰运气。
3. **修复后必须复跑同一探针**。只放行不验证等于没修：fork 主包加
   `Platform.isOhos` 分支后，重跑真机探针，确认返回值类型正确
   （存储要读回原值，`open` 要拿到明确的 `OpenResult`）。

判定纪律：`UnsupportedError` 出现在主包 Dart 栈 = 平台白名单问题；
`MissingPluginException` = 通道注册问题；`PlatformException` = 原生实现问题。
三者修法完全不同，探针输出必须把异常类型打出来。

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

### 权限分两级：`normal` 能 `atm perm -g`，`system_basic` 只能靠 ACL（P-131）

`atm perm -g` 不是万能的，它有三道门，缺一道都白跑：

```bash
hdc shell "atm dump -d -p ohos.permission.READ_IMAGEVIDEO"   # ① 看级别
openssl asn1parse -inform DER -in ~/.ohos/config/<profile>.p7b \
  | grep -o '"acls":{[^}]*}'                                  # ② 看 profile 有没有 ACL
hdc install -r build/ohos/hap/entry-default-signed.hap        # ③ 装不上就不是运行时问题
```

| 权限级别 | 同一份自动签名 profile 下的可行路径 |
|---|---|
| `normal`（`CAMERA`/`MICROPHONE`/`LOCATION`/`READ_MEDIA`） | 声明 + `atm perm -g -i <tokenId> -p <perm>` 预授权即可 |
| `system_basic`（`READ_IMAGEVIDEO`/`WRITE_IMAGEVIDEO` 等） | 必须 profile 的 `acls.allowed-acls` 里有它；本地 `"acls":{}` 时**声明就装不上**（9568289），不声明则恒 `denied`（`atm perm -g` 也会回 `is not requested by the application`） |

遇到 `system_basic` 时不要改插件代码试错，二选一：
拿到 ACL（AGC 受限权限 / `devecocli auth login` 后重生成签名材料），
或走不需要该权限的系统 Picker 路径。

### 前置失败必须 `BLOCK`，不许让下游用例"自己失败"（P-133）

权限/授权是**门**，不是**用例**。门没开时：

- 门本身用 `needsAuth: false` 跑，失败要如实 `FAIL`；
- 其余用例直接记 `BLOCK`（不计 ok、不计 fail），汇总单列 `blocked=N`；
- 错误路径用例要显式排除前置类错误码，否则会出现
  `OK :: PlatformException(code=no ohos.permission.WRITE_IMAGEVIDEO)` 这种假绿 ——
  它证明的只是"没有权限"，不是"错误路径正确"。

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

## 14. 第十轮：通道三态归因、权限三态归因、桌面依赖泄漏

这一轮（lab5/lab6）暴露的共同问题：**同一个"失败"表象背后是三种完全不同的机制**，
只看探针红不红无法定位，必须先按现象分叉。

### 14.1 通道调用三态：OK / MissingPluginException / TIMEOUT

| 现象 | 机制 | 首选排查 |
| --- | --- | --- |
| 正常返回值 | 通道通、方法名对、codec 对 | 再验证业务语义（P-95/P-97/P-98） |
| `MissingPluginException` | 方法名没被 ArkTS 处理，但 handler **有** `notImplemented()` 兜底 | 方法名代差（P-100）或联合插件版本不匹配 |
| `TIMEOUT`（无任何通道异常日志） | 方法名没被处理且 handler **没有** `notImplemented()` | 先读 ArkTS `onMethodCall` 的 default 分支（P-101） |

**硬约束：每个探针都必须带客户端超时**（本轮 `_probeTimeout = 20s`）。
没有超时的通道探针遇到第三种情况会永久挂住，整轮测试表现为"卡在某个插件不动"，
既拿不到 FAIL 也拿不到堆栈。

静态预判（真机前就该跑）：

```bash
node "$SKILL_DIR"/scripts/audit_adapter_surface.mjs --project <工程> | \
  node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);
    console.log({ok:j.ok,drift:j.methodDrifts,gap:j.methodGaps,hang:j.methodHangs,leak:j.desktopLeaks})})"
```

lab5 实测 `{ok:false, hang:1}` 与真机 `TIMEOUT after 20s` 一一对应；
lab4/lab6 实测 `{ok:true}` 与真机全绿一一对应。**这条对照本身就是审计准确性的证据。**

### 14.2 授权三态：没声明 / 用户拒绝 / 需要 ACL

| 现象 | 判别证据 | 处置 |
| --- | --- | --- |
| 完全没弹窗，插件自己打日志 "Please apply for ..." | hilog `[IsPermissionRequestedInHap]Can not find permission: X` | HAP `module.json5` 没声明（HAR 的声明不合并） |
| 弹窗出现、用户点了拒绝 | `authResults[0] != 0`，且 hilog 无 `IsPermissionRequestedInHap` | 业务侧引导去设置页 |
| 声明后 `hdc install` 失败 | `code:9568289 ... grant request permissions failed` | 该权限是 `system_basic`，要签名 profile 的 `acls` |

**判别纪律**：先看有没有弹窗，再看 hilog 有没有 `IsPermissionRequestedInHap`，
最后才看 `authResults`。三轮里最容易错的是把"没声明"记成"用户拒绝"。

**更优解**：能不申请就不申请。相册读写用 `photoAccessHelper.PhotoViewPicker`，
保存用安全控件（`SaveButton`），这些都不需要 `READ_IMAGEVIDEO`（P-102）。

### 14.3 桌面依赖泄漏：编译期就该拦下

`file_picker_ohos 1.0.1` 的 `if (dart.library.io)` 在鸿蒙为真 → 编进 Windows 实现 →
`win32 4.1.4` → `'UnmodifiableUint8ListView' isn't a type`。

判别命令（无需构建）：

```bash
node "$SKILL_DIR"/scripts/audit_adapter_surface.mjs --project <工程> | grep -E '"desktopLeaks": *[1-9]'
```

命中后不要试图升级 `win32`（4.x 全线依赖已删除的 API），直接 fork 适配包
删掉桌面实现与依赖（P-99）。

### 14.4 本轮真机结论（plugin_lab6 / plugin_lab5）

| 插件 | 结论 | 关键证据 |
| --- | --- | --- |
| `gal 2.3.3 + gal_ohos 1.0.0` | OK | `hasAccess=true requestAccess=true saved=probe_lab6`；3.0.1 时 `MissingPluginException` |
| `file_picker_ohos 1.0.1`（fork） | OK | `name=key.pem size=292 onDisk=292`，文件落在 `haps/entry/cache/file_picker/` |
| `app_settings_ohos 1.0.4` | OK | 前台切到 `com.huawei.hmos.settings`，`pages/home/SettingsHome` |
| `flutter_tts_ohos 4.2.5` / `receive_sharing_intent_ohos 1.0.0` | OK | `speak=1` / `initial=[] streamEvents=0` |
| `screen_capture_event_ohos 1.0.0` | 部分 | `watch/isRecording` OK；`request_permission` 无兜底 → `TIMEOUT` |

**验证方式说明**：全部用 `flutter run` / `hilog` / `uitest dumpLayout` 取值，
不用截图——截图无法给出控件树与 bundleName，也无法被断言消费。

---

## 15. 第十一轮：插件实例当 Context、多 EventChannel 挂载、能力布尔值

lab7（`screen_brightness 2.1.11 + screen_brightness_ohos 2.1.4` / `vibration 3.0.0 + vibration_ohos 0.0.3`）
暴露的共同点：**通道层返回成功，业务层没有效果**。这类问题不会进任何编译错误，也不会抛 Dart 异常。

### 15.1 NAPI Context 断言三态

`getContext(this)` 在插件类里不是"拿到应用 Context"，而是把 FlutterPlugin 实例交给 NAPI，
在 HarmonyOS PC 上直接触发：

```text
assertion (valueType == napi_object) failed: Wrong argument[0] type. Object expected.
```

对应 Dart 侧 `PlatformException(-9, value returns null)`。三态判别：

| 写法 | 结果 | 判别 |
| --- | --- | --- |
| `getContext(this)`（this = 插件实例） | NAPI 断言，返回 null 或方法挂起 | hilog 有 `valueType == napi_object`；Dart 侧 `-9 value returns null` / TIMEOUT |
| `getContext(ability)` | **同一断言**（Ability 不是 UI 组件） | 同上，别以为换成 Ability 就对了 |
| `ability.context` / `binding.getAbility().context` | 正常 | 无断言，system 亮度可读 |

静态预判：`audit_adapter_surface.mjs` 的 `plugin-context-misuse`（A43–A45）。
第二处独立样本：lab5 的 `screen_capture_event_ohos 1.0.0` 同样在插件类里调
`getContext(this)`（`prevent_screenshot` / `watch`），同一命令现在也会命中该 verdict。

### 15.2 声明了 abilityPluginBinding 却没实现 onAttachedToAbility

`screen_brightness_ohos 2.1.4` 在字段上引用 `abilityPluginBinding`，但类没有
`implements AbilityAware`，也没有 `onAttachedToAbility()` —— binding 恒为 null。
编译通过、注册成功，运行期所有依赖它的调用都是空操作。

判别：

```bash
grep -n "implements.*AbilityAware\|onAttachedToAbility" <plugin>/ohos/src/main/ets/**/*.ets
```

缺一即 `ability-binding-unattached`。

### 15.3 多 EventChannel 的 setStreamHandler 必须挂到对应实例

同一个插件有两个 EventChannel（system / application）时，把两个 `setStreamHandler` 都挂在同一个
handler 实例上，system 流永远没有生产者：Dart 订阅成功、不报错、永远 0 事件。
判别：每个 EventChannel 构造后紧跟的 `setStreamHandler(...)` 参数必须与该通道语义一致（P-104）。

### 15.4 set/reset 必须断言读回值，不是只看 Future 完成

`setWindowBrightness(-1)` 没 await 时，reset 的 Future 先完成，读回 `application` 仍是上一次 set 值。
PC 上 `getWindowProperties().brightness` 还会保留上次 set 值，不能拿它当"已回系统亮度"的证据。
探针必须三步都断言：`set(x)` → 读回 ≈ x → `reset()` → 读回 ≈ system 值（P-105）。

### 15.5 能力布尔值必须配一次真实操作

`vibration_ohos.hasVibrator()` 在无马达 PC 上返回 `true`；`vibrate()` 才暴露真相：
未声明 `ohos.permission.VIBRATE` 报 `201 Permission denied`，声明后报
`14600101 Device operation failed`。能力查询与真实操作矛盾时，**以真实操作为准**，
两个码必须分开记录（P-106）。

### 15.6 本轮真机结论（plugin_lab7）

| 插件 | 结论 | 关键证据 |
| --- | --- | --- |
| `screen_brightness 2.1.11 + screen_brightness_ohos 2.1.4` | PARTIAL → fork 后 OK | 原版 `-9 value returns null` + NAPI 断言；fork 后 system/application 均 0.498039，set 0.5 / reset 回 0.498039 |
| `vibration 3.0.0 + vibration_ohos 0.0.3` | PARTIAL | `hasVibrator=true` 与 `14600101` 矛盾；PC 无马达，真实振动不可验证 |

**验证方式**：`flutter run` 日志 + `hilog`，不截图；探针输出 `[PROBE] OK/FAIL` 可直接被断言消费。

---

## 16. 第十二轮：审计假阳性（Default\*Platform）、探针版本错配

lab8（`share_plus 13.3.1 + share_plus_ohos 1.0.0` / `local_auth 3.0.2 + local_auth_ohos 1.0.0`）
有两个教训，都不在适配包实现里，而在**判定工具与探针本身**。

### 16.1 `Default*Platform` 是兜底实现，不是待实现接口

`local_auth_platform_interface 1.1.0` 同时存在：

```dart
abstract class LocalAuthPlatform extends PlatformInterface { ... }        // 接口
class DefaultLocalAuthPlatform extends LocalAuthPlatform { ... }          // 包自带默认 MethodChannel 实现
static LocalAuthPlatform _instance = DefaultLocalAuthPlatform();           // instance 初值
```

审计按 `*Platform` 收接口名时会把这个兜底实现一起收进来，于是任何**正确**的适配包都被判
`surface-gap`（`missingInterfaces=["DefaultLocalAuthPlatform"]`）——而它的方法面其实 0 drift。

判别规则（只用结构证据，不用命名）：

```text
候选类 C 若 extends 的基类 B 本身也在候选集里 → C 是兜底实现，从接口面剔除
```

修复前后同一工程对比：

| | 修复前 | 修复后 |
| --- | --- | --- |
| `ok` | `false` | `true` |
| `gaps` | 1 | 0 |
| `local_auth` | `surface-gap/high` | `interface-complete/high` |
| `share_plus` | `interface-complete/high` | `interface-complete/high` |

自检 A50–A52 三向锁定（真实形状 / 审计链路 / 反向不误删）。见 P-107。

### 16.2 探针必须照锁定版本的源码写，不能照"最新文档"写

`local_auth 3.0.2` 的公开面与它依赖的 `local_auth_platform_interface 1.1.0` **不同名**：

| 层 | authenticate 形参 | 能力查询 |
| --- | --- | --- |
| `LocalAuthentication`（3.0.2） | `localizedReason:, biometricOnly:, persistAcrossBackgrounding:` | `canCheckBiometrics`（getter）/ `getAvailableBiometrics()` |
| `LocalAuthPlatform`（1.1.0） | `authMessages:, options: AuthenticationOptions` | `deviceSupportsBiometrics()` / `getEnrolledBiometrics()` |

照后者写探针，`flutter run` 直接死在 kernel 编译：

```text
Error: Couldn't find constructor 'AuthenticationOptions'.
Error: The method 'deviceSupportsBiometrics' isn't defined for the type 'LocalAuthentication'.
Target kernel_snapshot_program failed: Exception
```

这类**编译期类型错误**与适配包无关（ArkTS 还没被调用），必须先去
`~/.pub-cache/hosted/*/<pkg>-<version>/lib/` 读锁定版本的公开面再写探针。
见 P-108。

### 16.3 本轮 lab8 结论

| 插件 | 结论 | 关键证据 |
| --- | --- | --- |
| `share_plus 13.3.1 + share_plus_ohos 1.0.0` | PARTIAL（功能不可用） | `raw="SHARE_FAILED: 202: Called by non-system application."`；hilog `Is not system call`；`status=dismissed` 是插件吞异常后的假象 |
| `local_auth 3.0.2 + local_auth_ohos 1.0.0` | PARTIAL（能力受限） | `isDeviceSupported=false`、`biometrics=[]`、`authenticate` 抛 `noCredentialsSet`；审计 `capability-swallow` 告警 |

两条的共同点：**编译、安装、MethodChannel 全绿，问题只在真机操作阶段暴露**。
`share_plus` 的 `status=dismissed` 与 `local_auth` 的全 false 都是"看起来正常"的返回值，
必须靠 `raw` / 错误码 / hilog 才能判别。见 P-110、P-111。


---

## 17. 第十三轮：联邦实现的真伪、WebView attach 时序

lab9（`webview_flutter 4.14.1 + webview_flutter_ohos 3.15.0` /
`permission_handler 13.0.2 + permission_handler_ohos 0.0.8`）把两类
"名字对得上、运行时对不上"的问题分开暴露：一类是**包装错了**（独立插件冒充联邦），
一类是**调用早了**（WebView 未 attach）。

### 17.1 `*_ohos` 是不是联邦实现，要三处并查

`permission_handler_ohos` 名字与主包匹配，但 pubspec 没有
`flutter.plugin.implements: permission_handler`，通道是
`com.harmonycandies.permission_handler_ohos`，Dart 也不 `set...instance`。
结果主包 API 完全走不通：

```text
[PROBE] FAIL permission_handler.main.cameraStatus ::
MissingPluginException(No implementation found for method checkPermissionStatus
on channel flutter.baseflow.com/permissions/methods)

[PROBE] OK permission_handler_ohos.cameraStatus ::
status=PermissionStatusOhos.denied value=-1
```

判别三步：① pubspec `implements:`；② Dart 是否 import 主包 platform interface；
③ 通道名是否与主包一致。三者都不成立 → 独立插件，只能改业务 API 或补桥接层，
**改通道名无效**。审计输出 `surface-gap` + `standalone-adapter` 告警。见 P-112。

### 17.2 WebView 的 `channel-error` 多半是 attach 时序，不是注册问题

首轮探针 `loadHtmlString` 未 `await` 就求值：

```text
PlatformException(channel-error, Unable to establish connection on channel., null, null)
#0 WebViewHostApi.evaluateJavascript (package:webview_flutter_ohos/src/ohos_webview.g.dart:762)
```

`await loadHtmlString(...)` + 等 3 秒后同一工程通过：

```text
[PROBE] OK webview_flutter.htmlTitle :: title="probe_lab9" currentUrl=data:text/html;...
[PROBE] OK webview_flutter.canGoBack :: canGoBack=false
```

`evaluateJavascript` 没像 `clearCache`/`scrollTo` 那样 `waitControllerAttached()`，
Pigeon handler 也无 try/catch，同步异常逃出后原生不 reply，Dart 得到 `null` →
"通道连不上"。判断口诀：**WebView JS 求值报 channel-error，先延迟重试，别先查注册。**
见 P-115。

### 17.3 本轮 lab9 结论

| 插件 | 结论 | 关键证据 |
| --- | --- | --- |
| `webview_flutter 4.14.1 + webview_flutter_ohos 3.15.0` | OK（按正确 attach 时序） | 修正时序后 `title="probe_lab9"`、`canGoBack=false`；首轮 `channel-error` 是早于 attach |
| `permission_handler 13.0.2 + permission_handler_ohos 0.0.8` | PARTIAL | 主包 `MissingPluginException`；适配包自有 API 三条 `denied(-1)`；非法权限名也 `denied(-1)`；适配包无 `implements`，是独立插件 |

两条的共性：**它们在"插件是否注册成功"这一层都会骗人** ——
一个用 `_ohos` 名字让人以为联邦已接上，一个用 `channel-error` 让人以为注册失败。
都必须回到适配包源码结构与真实调用时序去判别。见 P-112、P-113、P-114、P-115。

## 18. 第十四轮：录音权限的真实归因、运行时安全告警

lab10（`record 6.2.1 + record_ohos 1.0.0`）的价值在于：上一轮看起来像
"这台 PC 不支持录音"的失败，其实是一次**权限未授予**；而"插件说成功"
与"文件真的有内容"是两件事。这一轮把「能力布尔值」从设计缺陷推进到
可判别的运行时症状。

### 18.1 `5400102` 不是"PC 不支持录音"，是 MICROPHONE 未授予

授权前 `start` 在 Dart 侧返回成功，落盘 0 字节；hilog 里是真实失败：

```text
RecorderServiceProxy: #408 SetAudioSource failed, error: 201
AVRecorderNapi: #252 failed to SetAudioSource, param audioSourceType, errCode = 331350054
AVRecorderNapi: #272 errCode: 5400102,
  errMsg: The operate SetAudioSource failed due to not permit in current state.
```

判别方法不是猜硬件，而是读 bundle 的权限状态：

```text
bm dump -n com.example.plugin_lab7
reqPermissionStates = [0, -1]      # 0=已授予, -1=未授予（MICROPHONE 未给）
```

外部授权后再看同一字段并复跑同一份代码：

```bash
hdc -t <target> shell "atm perm -g -i <accessTokenId> -p ohos.permission.MICROPHONE"
# reqPermissionStates 变为 [0, 0]
```

```text
record.start :: started
record.stop :: probe_lab10.m4a exists=true bytes=31593
record.start.retry.wav :: isRecording=true
record.stop.retry :: probe_lab10_retry.wav exists=true bytes=16579
```

结论：**AAC 31593 字节 / WAV 16579 字节**证明录音链路在 PC 上可用；
`5400102` 的正确归因是权限，不是平台能力缺失。声明了 `ohos.permission.MICROPHONE`
不等于安装后被授予，必须查 `reqPermissionStates`。

### 18.2 `record_ohos` 的"成功"是三处硬编码 + 两处抛错叠出来的

- `hasPermission` / `isEncoderSupported` 直接 `result.success(true)`，从不查
  `abilityAccessCtrl`，所以业务侧看不到未授权，`start` 也在 `prepare` 回调前就
  `result.success(null)`，异步失败只进 `console.error` → Dart 侧"成功但 0 字节"。
- `isRecording` 对 `this.recorder!` 无 null 守卫，未 `start` 时调用直接
  `Cannot read property isRecording of null`（`RecorderWrapper.ets:94:35`）。
- `result.error(code, e.message, e.cause)` 把 `undefined` 当 details 编码，
  Dart 只拿到 `Cannot read property __proto__ of undefined`，真实错误码全部丢失。

所以本插件只能判 **PARTIAL**：授权后核心能力真实可用，但权限查询/申请、
初始状态查询、错误透传三条都不成立。业务侧不能相信 `hasPermission()` 的布尔值。

### 18.3 审计要区分"判死"和"运行期告警"

`audit_adapter_surface` 初版对 lab10 给 `ok=false`，两处都是假阳性：
主包 `ios.*` 方法被当成 ohos 缺口；孤立 `getContext(this)`（在走不到的分支里）
被判死。修掉后同一工程 `ok=true`，但保留 **11 条 runtime warning** 覆盖上述
三类真实缺陷。要点：**假阳性要修，真告警不能一起吞**——verdict 与 warning
分开，`hardcoded-capability-true` / `unsafe-error-*` / `null-assert-deref`
只告警不改 verdict，由真机证据决定最终结论。见 P-117~P-120。

### 18.4 本轮 lab10 结论

| 插件 | 结论 | 关键证据 |
| --- | --- | --- |
| `record 6.2.1 + record_ohos 1.0.0` | PARTIAL | 未授权时 `hasPermission=true`、0 字节、hilog 5400102；`atm` 授权后 AAC 31593B / WAV 16579B；`isRecording` 初始 null 解引用；`result.error` 裸参数致 `__proto__` 解码错误 |

## 19. 第十五轮：`geolocator` 的接口版本漂移与 settings 子类断言

工程 `plugin_lab11`，HarmonyOS PC 真机（127.0.0.1:38381），Flutter 3.50.0+ohos-1.3.2。

### 19.1 先撞版本，再撞断言：两次失败分属两层

| 组合 | `pub get` | `build hap` | 真机 |
| --- | --- | --- | --- |
| `geolocator 14.1.2 + geolocator_ohos 0.0.3`（无 override） | 成功 | **失败**（kernel: `DateTime?` → `DateTime`） | 未到设备 |
| `geolocator 12.0.0 + geolocator_ohos 0.0.3` + override `platform_interface 4.1.1` | 成功 | 成功 | 18 项 17 过 |

所以"最新主包 + 现成适配包"这个默认选择是错的：caret 约束 `^4.1.0` 放行 4.4.x，
而 4.4.x 在 minor 内做了破坏性改动（`Position.timestamp` 收紧为非空）。见 P-121。

### 19.2 授权链路与定位能力（真机实测）

```text
geolocator.isLocationServiceEnabled      :: enabled=true
geolocator.checkPermission.initial       :: denied(0)
geolocator.getLocationAccuracy.initial   :: unknown(2)
geolocator.requestPermission             :: whileInUse(2)      # 系统弹窗，uitest uiInput click 本次使用允许
geolocator.checkPermission.after         :: whileInUse(2)
geolocator.getLocationAccuracy.after     :: reduced(0)         # bm dump reqPermissionStates=[0,0,-1]
geolocator.getCurrentPosition.precise    :: lat=31.2550671 lon=120.7519144 acc=10.0   # [0,0,0]
geolocator.getLastKnownPosition          :: lat=31.24650087 lon=120.78749992 acc=5000.0
geolocator.positionStream                :: events=2
geolocator.serviceStatusStream           :: status=enabled(1)
geolocator.isGeocoderAvailable           :: true
geolocator.getCountryCode                :: CN type=countryCodeFromLocation
geolocator.getAddressesFromLocation      :: 江苏省苏州市吴中区水八仙路与金澄湖路交叉口西460米
```

要点：**"大致位置"与"精确位置"是两次独立授权**，`getLocationAccuracy` 从
`reduced(0)` → `precise(1)` 恰好跟着 `bm dump` 的 `-1` → `0` 变化；
不看系统权限状态就无法区分"定位精度差"和"没给精确位置"。

### 19.3 应用层入口不可用：assert 收窄了公开参数类型

`Geolocator.getCurrentPosition()` 主包构造基类 `LocationSettings`，适配包断言只接受
`CurrentLocationSettingsOhos`，于是必然 `_AssertionError`（`ALL DONE results=18 fails=1`
的唯一 FAIL）。`getPositionStream` 同样有一条 `is LocationSettingsOhos` 的断言。
这属于**适配包 API 兼容缺陷**，不是权限问题 —— 权限已由 `bm dump` 独立确认。
见 P-122。

### 19.4 本轮 lab11 结论

| 插件 | 结论 | 关键证据 |
| --- | --- | --- |
| `geolocator 12.0.0 + geolocator_ohos 0.0.3 + platform_interface 4.1.1` | PARTIAL | 大致/精确授权、定位、EventChannel、地理编码、逆地理编码真机可用；`Geolocator.getCurrentPosition()` 应用层入口因 settings 子类断言失败；`14.1.2` 与适配包源码不兼容（P-121/P-122） |

审计侧：`audit_adapter_surface --project plugin_lab11` → `verdict=interface-complete`、
`runtimeSafetyWarnings=3`（2 条 `strict-settings-subtype-assert` + 1 条
`unsafe-error-detail`）。**注意**：lab11 是从 lab10 复制的工程，必须先重跑
`scan_project.mjs` 刷新 `.flutter-ohos/project-graph.json`，否则审计到的是 record。

## 20. 纯通道型插件的「两端通道名」核对（lab12，flutter_timezone）

不涉及 platform interface 的插件（`flutter_timezone`、`open_file` 这类），
审计能看到的唯一契约就是**通道名**，而适配包往往在 Dart 与 ArkTS 两侧各写一遍。
核对顺序：

1. 主包 Dart 的 `MethodChannel('...')` 名字（若主包还有 `_platform_interface`，
   默认通道常住在接口包里，两个文件都要看）；
2. 适配包 **Dart** 侧通道名（决定适配包自有 API 能不能用）；
3. 适配包 **ArkTS** 侧 `new MethodChannel(binding.getBinaryMessenger(), '...')`
   （决定主包 API 能不能用）；
4. 三方比对：主包 ↔ ArkTS 相同 = 主包 API 可通；Dart ↔ ArkTS 相同 = 适配包
   自有 API 可通；**两侧都要对齐，不能只改一边**。

lab12 实测（HarmonyOS PC / API 26 / arm64）：

```text
原样依赖                 main.* 3 条 MissingPluginException，ohos.* 4 条 OK      ok=4/7
只把 ArkTS 改成主包通道   main.* 3 条 OK，ohos.* 4 条 MissingPluginException      ok=3/7
两端都改成主包通道        main.* + ohos.* 共 7 条全 OK                          ok=7/7
```

```text
[PROBE] OK main.getLocalTimezone            :: identifier=Asia/Shanghai localizedName=null
[PROBE] OK main.getLocalTimezone(locale=zh_CN) :: identifier=Asia/Shanghai localizedName=null
[PROBE] OK main.getAvailableTimezones       :: count=473 first=Africa/Abidjan
[PROBE] OK ohos.getLocalTimezone            :: identifier=Asia/Shanghai
[PROBE] OK ohos.getAvailableTimezones       :: count=473 isList=true first5=Africa/Abidjan,...
```

要点：

- `i18n.TimeZone.getAvailableIDs()` 的返回值装进 `@kit.ArkTS` 的 `List<String>`
  再 `result.success(List)` 是可行的 —— 落地到 Dart 是真正的 `List`（473 条），
  不必先转 `Array`；
- 主包 `flutter_timezone 5.1.1` 对返回值宽容：`String` 直接包成
  `TimezoneInfo(identifier: ...)`，`List<String>` 逐条映射，所以**载荷不需要改**；
- 主包 API 通了不等于适配包 Dart API 也通：两者的通道名是两个独立常量。

## 21. 「打开/跳转类」插件的判定：看前台 root 与 AMS 匹配日志，不信返回值（lab13，open_file）

`open_file` 这类插件只是把 Want 交给系统，插件自己**没有能力**知道文件最终有没有被读。
`done` 只代表 `startAbility` 这一步没抛错。判定必须三方对齐：

1. **Dart 返回值**：`OpenResult.type`（`done` / `fileNotFound` / `noAppToOpen` / `error`）；
2. **AMS 匹配日志**：`hdc shell hilog -x | grep -E "implicit_start_processor|IsSpecificMimeType|startAbilityInfo created"`；
3. **前台 root**：`hdc shell uitest dumpLayout -p /data/local/tmp/x.json`，看顶层
   `"type":"root"` 的 `bundleName`/`abilityName`（必要时 `hdc file recv` 拉回来解析）。

只有三者同时成立才算"文件真的打开了"：返回值 `done` + 无匹配失败 + 前台 root 是目标应用。

lab13 实测（HarmonyOS PC / API 26 / arm64，同一 HAP）：

```text
原样适配包, type=image/*  → done，但 AMS: specific mimeType not allow contains *
                            前台 = 系统"选择打开方式"面板          → 假成功（P-124）
原样适配包, .txt 推断类型 → done，前台 = com.huawei.hmos.hinotepad → 真成功
fork + normalizeType      → image/* 收窄为 image/png，
                            前台 = com.huawei.hmos.hipreview/MainAbility → 真成功
```

要点：

- `startAbility()` 返回 `Promise`：**同步 try/catch 抓不到隐式 Want 匹配失败**（P-123）；
  但改成 `.then/.catch` 也只覆盖"派发"，BMS 的匹配失败仍发生在 Promise resolve 之后；
- `type` 不能带 `*`：`image/*`、`*/*` 会被 `default_app_mgr:IsSpecificMimeType`
  直接拒绝，按扩展名收窄成 `image/png` 这类具体 MIME 才会真正匹配；
- 探针里把"返回值符合预期"写成断言（`expected=... verdict=PASS/FAIL`），
  否则"没抛异常"会被误报成全绿 —— lab13 原样 7/7 里就有 2 条是假的。

## 22. 错误透传类插件的判定：看 `PlatformException` 的 code/message 是否带原始信息（lab14，flutter_image_compress）

`flutter_image_compress` 的正向压缩用例首轮就能全绿，真正的问题只在**错误路径**：

```text
原样适配包, missing.file → CompressError(code=undefined)     hilog: code is undefined（P-125）
原样适配包, corrupt.jpeg → CompressError(code=undefined)     hilog: raw=ctor=String（P-125）
原样适配包, 任意错误     → message=compressWithFile   真实原因在 details 被丢弃（P-126）
fork + 归一化 + 槽位纠正 → decode_failed + "Bad source..."   → 可用
```

要点：

- **不要只看"抛没抛异常"**：两个错误用例都"抛了"，`ok=8/8`，但 `code=undefined`，
  业务无法按错误类型分支，也看不到原因。判定要断言 `code` 和 `message` 的**内容**。
- OHOS 媒体 API 的 Promise 可能**以裸字符串拒绝**（`createPixelMap` 实测 `ctor=String`），
  所以 `catch (e) { e.code; e.message }` 在真机上会拿到两个 `undefined`。
  归一化写成 `e?.message != null ? String(e.message) : String(e)`，并按阶段归类
  （`decode_failed` / `encode_failed`）。
- `result.error(code, message, details)` 的槽位有语义：Dart 适配层通常只读 `message`，
  把方法名放 message、真实错误放 details，等于让真实错误对调用方不可见（P-126）。
- 判定顺序：先 hilog 看 `code is undefined` / `ctor=String` 定位 P-125，再看 Dart 侧
  `CompressError.message` 是否等于通道方法名定位 P-126；两者互相独立、可叠加。

## 23. 缩略图/取帧类插件的判定：素材要多个关键帧，尺寸与时间点都要验（lab15，video_thumbnail）

`video_thumbnail` 首轮的正向用例几乎全绿，问题只在**参数语义**上：

```text
原样适配包, maxWidth=480, maxHeight=0 → 1920x1080   一维为 0 两维都被忽略（P-127）
原样适配包, NEXT_SYNC 请求 6000ms      → 3.003s 帧   SYNC 对齐到关键帧（P-128）
原样适配包, 缺失/损坏/非法目录         → code=""      错误码全空（P-129）
fork: 补维 + AV_IMAGE_QUERY_CLOSEST + 稳定错误码 → 30/30
```

四条必测：

1. **尺寸**：`(480,0)`、`(0,270)`、`(640,360)` 三组都要跑，并读输出文件
   （`decodeImage` 或解析 JPEG/PNG 头）拿到**实际像素**，不能只信返回值非空。
   单维请求返回源分辨率即为 FAIL（P-127）。
2. **时间点**：素材必须**多个关键帧 + 画面在动**（lab15 用 `butterfly.mp4`，
   关键帧 `[0, 3.003, 6.006]s`）。做 0–7s 连续扫描，比对相邻帧字节差异；
   整段相同或阶梯跳变 = SYNC 对齐（P-128）。**单关键帧素材不能用来判定时间点** ——
   它每个时刻都返回同一帧，会把 P-128 完全掩盖（lab15 第一版探针就栽在这里）。
3. **错误路径**：缺失文件 / 损坏文件 / 非法输出目录 / 空路径四条，断言
   `PlatformException.code` 是稳定、可区分的非空串（P-129），并且 message 带原始原因。
4. **重复性**：同一时间点连跑 3 次，输出字节必须一致；否则说明取帧不稳定。

留证要点：把每帧的 `bytes` 长度、magic（`ffd8ff` / `89504e47`）、尺寸、
与 t0 的差异百分比一起打进日志 —— 这样"画面确实变了"和"尺寸确实缩了"
都能由日志复算，不依赖截图。

## 24. T1 纯 Dart 图形/截图类包：解析成功 ≠ 渲染正确（lab19）

`flutter_svg` / `lottie` / `screenshot` 没有任何 OHOS 原生代码，`pub get` + 编译通过
只能证明"能在鸿蒙上加载"，不能证明**画出来是对的**。lab19 的验收口径：
**每一类至少一次真实光栅化 + 像素读回**。

```dart
// ① 解码（SVG 用 vg.loadPicture，Lottie 用 fromByteData，截图用 instantiateImageCodec）
final info = await vg.loadPicture(SvgStringLoader(src), null);
final img = await info.picture.toImage(100, 100);
// ② 必须读像素，不能只看"非空"
final rgba = await img.toByteData(format: ui.ImageByteFormat.rawRgba);
expect(_px(rgba!, 100, 25, 50), isNear([255, 0, 0, 255]));  // 左半红
expect(_px(rgba, 100, 75, 50), isNear([0, 0, 255, 255]));    // 右半蓝
```

lab19 实测（`/tmp/plugin_lab19_run3.log`，12/12）：

| 用例 | 断言要点 | 实测 |
|---|---|---|
| S2 SVG 解码+光栅 | 尺寸 100x100 + 左红右蓝像素 | `left=[255,0,0,255] right=[0,0,255,255]` |
| S3 SVG 组件挂载 | 挂 300ms 零 `FlutterError` | `mounted 300ms, flutterErrors=0` |
| L2 Lottie 帧推进 | progress 0→1 时方块从 x=20 移到 x=80 | `f0@20=蓝, f30@20=透明, f30@80=蓝` |
| P1 截图 | PNG 头 + 解回 100x100 + 像素左右色 | `png=334B 100x100` |
| P2 pixelRatio=2 | 输出必须 200x200 | `200x200` |
| P3 captureAndSave | 文件真实落盘 + 可解码 | `574B 175x175 dpr=1.75` |
| P4 未挂载 controller | 必须回 `null`（不崩） | `returned null as documented` |
| P5 captureFromWidget | 120x80 绿块中心像素 | `120x80 center=[0,204,0,255]` |

四条纪律：

1. **期望值先标定再断言**：lottie `endFrame = op - 0.01`、截图默认 `pixelRatio = dpr`。
   凭直觉写 `30` / `100x100` 会得到 3 条假红（P-134）。
2. **错误路径必须显式抛**：畸形 SVG → `XmlParserException`，畸形 JSON →
   `JsonEncodingException`；"解析失败但返回空图"要在探针里判 FAIL。
3. **动画要证明"帧变了"**：只断言 `endFrame` 不够，必须画两帧并比对像素位置。
4. **不依赖截图判结论**：像素值以 `rawRgba` 打日志，截图只作辅助；
   日志一行就能复算尺寸、颜色与 dpr。

## 25. T1 剪贴板类包：`null` 先归因再判（lab20）

`pasteboard` / `clipboard_watcher` / 任何"读写系统剪贴板"的包，在 OHOS 上要按
**三条独立通道**分别验收，否则结论一定错：

| 通道 | 谁实现 | 判据 |
|---|---|---|
| `Clipboard.getData / setData` | Flutter engine `SystemChannels.platform` | 读需 `READ_PASTEBOARD`（system_basic+user_grant，见 P-131/P-135）；未授权时 engine **静默 `success(null)`** |
| `MethodChannel('pasteboard')` | `pasteboard` 包自带的 host 实现 | 无 OHOS 实现 → `MissingPluginException`（读）/ 静默 no-op（`writeImage`，P-136） |
| 插件自有通道 | 如 `clipboard_watcher` 的 `start/stop + onClipboardChanged` | 需自建 ArkTS 桥接（`pasteboard.on('update')`），并验 stop 后 0 事件 |

```dart
// ① 读回 null 时先打 engine 通道做对照，再下结论
final raw = await SystemChannels.platform.invokeMethod('Clipboard.getData', 'text/plain');
// raw == null 且无异常 → SILENT_NULL(permission)，不是"剪贴板为空"
// ② 每个 API 记录 throw / silent-noop / ok 三态，禁止用"unsupported ⇒ null"一把梭
// ③ 事件类必须验"stop 之后写剪贴板 0 事件"，否则 start 的 OK 毫无意义
```

lab20 实测（`/tmp/plugin_lab20_run4.log`，`SUMMARY ok=11 fail=0`）：

| 用例 | 断言要点 | 实测 |
|---|---|---|
| B0 engine 对照 | 直打 `Clipboard.getData` | `raw=null err=none` → 权限静默拒绝 |
| B1/B2 text | 写成功 + 读 silent null（带归因） | `read=null silently (ACL empty, install 9568289)` |
| B3 `files()` | 无桥接必须显式 `MissingPluginException` | `No implementation found for method files` |
| B4 `image` | 显式 `MissingPluginException`（不是 null） | 包 API 与直连均为 `MissingPluginException` |
| B5 `writeImage` | 静默 no-op，但读回必抛 | `png=222B silent no-op; image -> MissingPluginException` |
| C1–C5 watcher | start → 2 事件 / stop 0 事件 / restart 1 事件 / 末次 stop 0 事件 | 全绿 |

两条纪律：

1. **`null` 不是结论，`null` 是线索**：必须用直连通道对照区分
   "权限静默拒绝 / 平台未实现 / 剪贴板确实为空"。
2. **事件监听要验负向**（stop 后不触发），并在 restart 后重新验正向，
   否则 `off('update')` 没解绑也看不出来。

## 26. 不用 `flutter run`：构建→安装→拉起→`hilog -x` 直采（lab22）

真机迭代时最稳的闭环不是 `flutter run`，而是四步手工闭环——日志干净、无 attach 干扰、
可反复重放，也不需要任何截图：

```bash
export HDC=<sdk>/toolchains/hdc
flutter build hap --debug                     # 只重建增量，通常 20-30s
$HDC install -r build/ohos/hap/entry-default-signed.hap
$HDC shell "aa force-stop <bundle>"
$HDC shell "hilog -r"                         # 清缓冲，之后的才是本轮
$HDC shell "aa start -b <bundle> -a EntryAbility"
sleep 8
$HDC shell "hilog -x" | grep "flutter settings log message"
```

要点：

| 事项 | 结论 |
|---|---|
| Dart `print()` 去哪了 | hilog 里 tag `A00000/<bundle>/XComFlutterOHOS_Native`，消息前缀 `flutter settings log message:` |
| 为什么不用 `flutter run` | 它 attach 时会把**设备侧已有的日志**一起打印出来，于是日志里混进上一轮的 `PROBE` 行（连毫秒数都一样，且出现在 `Built ...` 之前）——拿它判定会得出「补丁没生效」的假结论 |
| 探针怎么收尾 | 跑完 `exit(0)`，进程退出后通知/权限等状态仍留在系统里，方便二次核对 |
| 构建产物没更新 | 只在 Dart 改了也会重打 hap；若改的是插件 `ohos/*.ets`，确认 `ohos/entry/oh_modules/<plugin>` 已指向你的 path 依赖，再 `flutter build hap` |
| `install -r` 之后必须 `aa force-stop` 再 `aa start` | 覆盖安装不会杀掉正在跑的旧进程；不 force-stop 就直接 start，会复用旧进程旧代码，于是改了 `hilog -r` 也看不到新探针输出——这是「补丁没生效」的第二种假象 |

**免截图的 UI 取证**：`hdc shell uitest dumpLayout -p /data/local/tmp/x.json` 后把 JSON 拉回本地，
按 `attributes.bundleName` 过滤窗口、按 `attributes.text` 断言文案。截图无法被脚本断言，
布局树可以——而且能精确定位可点节点坐标（`bounds`）。

## 27. 通知类插件（lab22，flutter_local_notifications）：三段式验收

| 段 | 断言 | 取证 |
|---|---|---|
| 授权 | `requestPermissions()` 返回 `true`；未点框时 **不许**把它当失败 | 布局树里的 `com.ohos.notificationdialog` + `Text('允许“…向你发送通知？')`（P-140） |
| 投递 | `show(id)` 返回成功后，**通知中心里必须能读到该 title** | `uitest uiInput swipe 1400 3 1400 1200 600` 拉下通知中心 → dumpLayout → `text='OHOS-PROBE-2104, 刚刚, after cancelAll'` |
| 撤销 | `cancel(id)` / `cancelAll()` 之后，通知中心里对应 title **消失** | 同一份布局树：2101/2103 全无，只剩 2104 |

配套纪律：

1. `show()` 返回成功 ≠ 通知真的出现——必须去通知中心读一次 title（同 P-134 的思路：返回值不是证据）。
2. `cancel(id)` 抛 `ClassCastException` 时先查**两端参数形状**，别急着怀疑原生实现（P-139）。
3. 未实现的方法要有**两条**独立证据：Dart 侧 `UnimplementedError` + 裸通道 `MissingPluginException`
   （lab22 N6/N8/N9），只报一条容易把「fork 少实现」误记成「平台不支持」。

lab22 实测（`/tmp/lab22_hilog5.txt`，`SUMMARY ok=12 fail=0`）：注册 / initialize（权限关 false→开后 true）/
requestPermissions / show / cancel / cancelAll / 通知中心可见性 全绿；
`pendingNotificationRequests` 与 `zonedSchedule` 为 Dart 侧 `UnimplementedError`，
裸通道 `zonedSchedule` 为 `MissingPluginException`。

## 28. 下载类插件（lab29，flutter_downloader）：本地可控服务 + fork 修复闭环

**为什么不用公网 URL**：暂停/取消需要「还在跑」这个时间窗，公网小文件 700ms 就完成了；
鉴权需要服务端能反向证明 header 真的到了。做法是在主机起一个限速 + 鉴权的 HTTP 服务，
用**主机 LAN IP**（不是 `127.0.0.1`，见 P-151）让应用访问。

```python
# /big.bin: 2MiB 按 64KiB/120ms 分块写出（约 4s，pause 稳）
# /auth.bin: 仅当 header x-probe: yes 返回 200，否则 403
```

验收矩阵（11 项，`/tmp/lab29_hilog5.log` `SUMMARY ok=11 fail=0`）：

| # | 断言 | 关键证据 |
|---|---|---|
| T3 | 带 header 下载完成，且 `loadTasks().savedDir == 传入 savedDir`、字节数相等 | `savedDir=/data/storage/el2/base/files/flutter file=4096` |
| T4 | 不带 header 必 failed | 服务端 403 → DB `status=4 progress=-1` |
| T5 | pause 发生在 running 且 progress<100 | `progress=28 -> paused 43` |
| T5b | resume 后完整 2MiB | `size=2097152` |
| T6 | cancel 后状态**恒** canceled（不是只看 `cancel()` 返回） | 修 P-149 后 `status=canceled progress=-1` |
| T7 | retry 生成新 taskId 并 complete | `新任务=57306875 size=2097152` |
| T8 | loadTasks 行数与状态分布正确 | `4 条，3 complete + 1 failed` |
| T10 | `showNotification:false` 被拒绝（负向） | `taskId=null`（错误码 8） |

**fork 纪律**：适配包的坑优先在 fork 里修（`plugin_lab29/forks/flutter_downloader_ohos`），
宿主 `pubspec.yaml` 用 `path:` 指过去，再用**同一份探针**复跑；报告里「原版现象」与「修后结果」
必须分别是两条日志，不许用修后日志覆盖原版证据。

## 29. 纯 Dart 批量探针（lab30）：`import` 成功 ≠ 能用，必须逐项调用并断言值

**为什么要一批一起跑**：纯 Dart 包没有通道、没有 hilog 特征，失败往往只是一个
`UnsupportedError` 或返回空值。六个包放进同一个 App、每项独立 try/catch，
一次构建就能拿到一张"谁真能用"的表（`/tmp/lab30_hilog1.log` `SUMMARY ok=5 fail=1`）。

验收原则：

| 原则 | 反例（实测） |
|---|---|
| 每个包都要**真的算出结果并断言**，不能只 `import` + 构造 | `crypto` 必须比对 `sha256('abc')` 的标准值，不是只 new 一个 `Digest` |
| 静态字段通过 ≠ 动态能力可用 | `system_info2` 的 `operatingSystemName` 能读，是因为 fork 修过；原版连静态字段都抛 `UnsupportedError` |
| 动态 API 要**逐个** probe 并记录失败点 | `getTotalPhysicalMemory / getTotalStorage / userDirectory` 各自 try/catch，失败要打印具体方法名 |
| 平台映射后的数值要标"可信度" | `system_info2` 在 OHOS 上 `freeStorage == totalStorage`（`stat -f` 在沙箱挂载点不可信），只断言"能读出来"，不断言精确容量 |
| 网络类要打真实 endpoint | `internet_connection_checker_plus` 断言 `hasInternetAccess=true`，不是只构造对象 |

**批量探针骨架**：

```dart
Future<void> t(String name, Future<void> Function() body) async {
  try { await body(); _emit('$name PASS'); ok++; }
  catch (e) { _emit('$name FAIL ${e.runtimeType}: $e'); fail++; }
}
// 每项内部：调用 → _emit 实际值 → _expect(符合预期)
```

**纯 Dart 包也要先扫源码**：判"免适配"之前，`grep -rn "switch *( *Platform\.operatingSystem" <包>/lib`
必须为 0，或 case 里有 `'ohos'`/已映射到 `linux`（P-152）。判型脚本已把这一步做进 T1 必查项。

## 30. 纯 Dart 聚合包 / 桌面 FFI 包（lab31）：传递依赖与动态库加载器

**适用**：包自身没有 `android/ios/ohos` 目录、没有 MethodChannel，看起来"纯 Dart 免适配"，
但会做文件下载/缓存/数据库/路径访问（如 `flutter_cache_manager`），或依赖 `sqflite_common_ffi` / `sqlite3`。

**先分层探针，再判整包**：不要一上来就断言聚合包的功能，先分别打它的每个传递依赖：

```dart
await t('D1 getDatabasesPath', () async {
  final p = await getDatabasesPath().timeout(const Duration(seconds: 8));
  _emit('D1 path=$p');
});
await t('D3 getTemporaryDirectory', () async {
  final d = await getTemporaryDirectory().timeout(const Duration(seconds: 8));
  _emit('D3 temp=${d.path}');
});
```

| 观测 | 结论 |
|---|---|
| `D3/D4` 抛 `MissingPluginException ... path_provider` | 缺 `path_provider_ohos`，加 `path_provider_ohos: 2.2.1`（P-154） |
| 聚合包功能卡满 30s 超时、但服务端已收到 GET | 下游 Future 永不完成（多半是路径/DB 层没有实现），**不是网络问题**，按耗时逐层探针定位 |
| `sqflite_common_ffi` 报 `Failed to load dynamic library 'libsqlite3.so'` + `ld-linux-aarch64.so.1` | 桌面 FFI 不可用，改 `sqflite_ohos`（P-153） |

**关键陷阱**：
- 补依赖后必须 `flutter pub get` 再 `flutter build hap`。只跑 build 不重解析，
  `GeneratedPluginRegistrant.ets` 里不会出现新插件（本机实测：直接 build 只有 `SqflitePlugin`，
  pub get 后才有 `PathProviderPlugin`）。
- "超时"和"抛异常"是两种失败：缺 `path_provider` 在下载流里表现为超时，
  日志里搜不到 `MissingPluginException`，别据此以为"没有插件问题"。

**预期通过态**（lab31 `/tmp/lab31_hilog7.log`）：
`D1 getDatabasesPath PASS` → `D2 openDatabase default sqflite PASS` →
`D3 temp=/data/storage/el2/base/cache` → `E1 file=... size=65536` →
`getFileFromCache=FileSource.Cache`。

## 31. FFI / 预编译 core 型包（lab32）：错误形态是"符号/架构"，不是 `MissingPluginException`

**适用**：`isar`、`super_clipboard`、`sqlite3`、`drift` 这类**不走 MethodChannel**的包 ——
它们用 `dart:ffi` / native-assets 调原生符号，或直接随包分发预编译 `.so`。

**第一原则：只 catch `MissingPluginException` 会把它们全放过。** 这四类错误必须分开记：

| 错误指纹（hilog） | 含义 | 处置 |
|---|---|---|
| `do_dlsym failed: Symbol not found: <sym>` / `Failed to lookup symbol` | FFI 符号不在宿主进程里（`super_clipboard`） | 换库，或用 OHOS NDK 重编并导出符号（P-156） |
| `Unsupported processor architecture "ohos_arm64"` | 预编译 core 没有 ohos 变体（`isar`） | 换存储或自编 core，`download:true` 无效（P-155） |
| `Failed to load dynamic library 'libsqlite3.so'` + `ld-linux-aarch64.so.1` | 桌面 FFI 库（`sqlite3` / `drift NativeDatabase`） | 改 `sqflite_ohos`；系统 sqlite 也不能借（P-153） |
| `Exception: No platform selected` / `Unsupported operation: isEnabled` | 包内平台断言走 noop（`hotkey_manager` / `launch_at_startup`） | 需自建桥接，Dart 侧要能力探测 |

**探针模板**（一趟构建同时测 4 类）：

```dart
// 1) 真走 NativeDatabase（不要只测 sqlite3 原始 API —— 那只证明底层库，不证明 drift）
final db = NativeDatabase.memory();
await db.ensureOpen(_DriftUser()).timeout(const Duration(seconds: 15));
final rows = await db.runSelect('SELECT 1 AS one', const []);

// 2) 系统库 soname 扫描：别假设"系统自带 libsqlite 可以用"
for (final name in ['libsqlite.z.so', 'libsqlite.so', 'libsqlite3.so']) {
  try {
    final lib = DynamicLibrary.open(name);
    final ver = lib.lookupFunction<Pointer<ffi.Utf8> Function(),
        Pointer<ffi.Utf8> Function()>('sqlite3_libversion');
    _emit('$name=OK(ver=${ver().toDartString()})');
  } catch (e) { _emit('$name=FAIL(${e.runtimeType})'); }
}

// 3) 构造不等于可用：super_clipboard 的 instance 非 null，首次 read 才炸
final cb = SystemClipboard.instance;
_emit('instance=${cb != null}');
await cb!.read().timeout(const Duration(seconds: 10));
```

**lab32 实测结论**（`/tmp/lab32_hilog2.log`，`SUMMARY ok=2 fail=6`）：
`multicast_dns PASS`（5 条 PTR 服务）、`isar/sqlite3/drift/super_clipboard/tray_manager/hotkey_manager` 全 FAIL，
系统 sqlite 四个 soname 全不可 dlopen；`registrant` 为空属正常（这些包都没有 OHOS MethodChannel 实现）。
`ping_discover_network 0.0.2` 不支持 null safety，Dart 3.14 下依赖无法解析 → 记 `BLOCKED`，不要写成"支持"。

## 32. 联邦 `platform interface` 型与"静默 noop"型（lab33）：PASS 的两种假象

**适用**：`flutter_blue_plus`、`audio_session`、`uni_links`、桌面类插件批量验收后，
发现"有的抛异常、有的静默成功"，需要把**误判为 PASS** 的两类挑出来。

**假象 A：`is unsupported on this platform`（联邦型）**

```dart
// 错误形态（无通道名，先 grep 定位再判断）
UnsupportedError: Unsupported operation: flutter_blue_plus is unsupported on this platform
```
判别命令（比读包源码快）：
```sh
grep -rln "is unsupported on this platform" ~/.pub-cache/hosted/pub.dev/
```
命中 `*_platform_interface` 即说明：OHOS 构建没有任何子包注册，`XPlatform.instance` 为 null。
处置：找 `<pkg>_ohos` endorsement；没有就是"要自建整套联邦子包"。

**假象 B：`configure()` 返回成功但什么都没做（noop 型）**

`audio_session 0.2.4` 的 `configure(music())` 在 OHOS 上正常返回、`isConfigured=true`，
但源码 `core.dart:210-212` 在非 android/ios 平台直接 `// Unsupported platform - ignore.`。
**这类 PASS 必须作废**，改成「API 可调用但功能未实现」。

验收三步（对"无返回值 / `Future<void>` 的设置类 API"强制）：

1. `grep -nE "Platform\.is|kIsWeb|defaultTargetPlatform" <pkg>/lib/src/*.dart` —— 平台分支有没有 ohos？
2. `grep -nA6 "flutter:" <pkg>/pubspec.yaml` —— `plugin.platforms` 有没有 ohos？
3. 断言**副作用**（原生回调/系统状态变化），不要只看 Future 完成。

**lab33 结果对照**（`/tmp/lab33_hilog1.log`，`SUMMARY ok=1 fail=5`）：

| 探针 | 现象 | 结论 |
|---|---|---|
| `T1 objectbox 4.3.1` | `Could not load ObjectBox dynamic database library. Platform: ohos` | 预编译 core 预检拒绝（P-155） |
| `T2 flutter_blue_plus 1.36.8` | `is unsupported on this platform` | 联邦单例为空（P-157） |
| `T3 audio_session 0.2.4` | 全绿，但 `configure` 从未进通道 | **假 PASS**，功能未实现（P-158） |
| `T4/T5/T6 acrylic / uni_links / displaymode` | `MissingPluginException` | 通道型未适配（常规处置） |

> 结论模板：`PASS` 只用于"副作用被观测到"；"没抛异常"最多算 `部分（API 可调用，功能未验证）`。

## 33. FFI hang / Pigeon channel-error / 吞异常假默认值（lab34）

lab34 八个插件全部无 OHOS 实现，但**失败形态有四种**，只按 `MissingPluginException` 判定会漏掉三种：

| 插件 | 日志形态 | 类别 |
|---|---|---|
| `rive 0.13.20` | `TimeoutException: Future not completed`（20s，无异常） | FFI 初始化 hang（P-159） |
| `pdfx 2.11.0` | `PlatformException(channel-error, Unable to establish connection on channel.)` | Pigeon BasicMessageChannel（P-160） |
| `wifi_iot 0.3.19+3` | 返回 `false`；hilog 另有 `MissingPluginException : ...` | 吞异常返回默认值（P-161） |
| `volume_controller` / `flutter_contacts` / `speech_to_text` / `torch_light` / `flutter_app_badger` | `MissingPluginException` | MethodChannel 型（常规） |

**判定顺序（每轮探针固定执行）**：

1. **先看返回值是否可能是默认值**：`false` / `null` / 空列表 / `0` 都不算 PASS，
   必须找到正向副作用（真实状态变化、非默认数据、原生回调）。
2. **再搜三种宽松失败信号**：
   ```sh
   grep -aE "MissingPluginException|channel-error|Unable to establish connection" hilog.log
   grep -aE "Unsupported operation|is unsupported on this platform|Unsupported processor architecture|do_dlsym|Could not load" hilog.log
   grep -aE "TimeoutException|Future not completed" hilog.log
   ```
3. **超时必须按插件独立计时**：rive 的 20s 超时是 FFI Completer 永不完成，
   不是首帧慢；不能用"延长等待"掩盖。
4. **源码交叉验证**（三条 grep）：
   ```sh
   grep -n "catch (MissingPluginException)" <pkg>/lib/*.dart        # 吞异常？
   grep -rn "BasicMessageChannel" <pkg>/lib | head                  # Pigeon？
   grep -n "platforms:" -A12 <dep>/pubspec.yaml                      # FFI core 有 ohos？
   ```

lab34 真正结果：`SUMMARY ok=0 fail=8`（原始 `ok=1` 因 wifi_iot 返回 false 被误计，审计后降为 0）。

## 34. 设置回读 / 删除契约 / 适配包占位实现（lab36）

lab36 六个插件在**同一 HAP 内**逐个独立超时执行，结果：

| 插件 | 日志形态 | 判定 |
|---|---|---|
| `camera 0.12.2` | `MissingPluginException(No implementation found for method availableCameras on channel plugins.flutter.io/camera)` | FAIL（无 OHOS 实现） |
| `sound_mode 3.1.1`（OHOS fork） | `set(silent)=silent`，立即 `get=normal` | FAIL（setter 回显入参，状态未变，P-164） |
| `flutter_appauth 12.1.0`（OHOS fork） | `PlatformException(2300007, Failed to connect to the server)` | PARTIAL（通道已注册、原生发起网络请求；未完成 OAuth） |
| `flutter_keychain 2.3.0`（OHOS fork） | put/get 回读一致，remove 后 get 为 null | OK |
| `biometric_storage 5.0.1`（OHOS fork） | write/read 成功；delete 后 read 抛 `24000002 The asset is not found.` | PARTIAL（写读可用，删除后读违反 null 契约，P-165） |
| `smart_auth 3.2.0`（OHOS fork） | 全部 Pigeon 回 `UNSUPPORTED / SMS Retriever is not available on OpenHarmony.` | FAIL（占位实现，P-166） |

**固定判定动作**：

1. **设置类 API 必须 `set → get` 回读**：返回值等于入参不算证据；
   回读不变即 FAIL。不要只断言“没有异常”。
2. **删除类 API 必须 `delete → read`**：契约若声明文件不存在返回 `null`，
   抛 `NOT_FOUND` 就是缺陷；write/read 成功只能证明存储链路可用。
3. **`hasAdaptation=true` 只代表存在适配仓库**：还要看 ArkTS 是否只是注册通道后固定回
   `UNSUPPORTED` / noop。正向数据（非空签名、回读一致、真实 token/文件）才是 PASS。
4. **PARTIAL 的边界**：有原生侧可观测副作用但业务闭环未完成（如 OAuth 未拿到 token、
   删除语义有缺陷）才记 PARTIAL；只是“函数返回了”仍记 FAIL。
