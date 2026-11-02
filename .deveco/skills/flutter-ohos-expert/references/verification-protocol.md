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
hdc shell hilog -x -T Flutter                          # 导出并按 tag 过滤
```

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

**这一节纠正一个流传较广的错误做法。**

想验证 `.p12` 与 `.cer` 是否配套，**不能用 `keytool` 比证书指纹**：

- `.p12` 里是**自签名**证书
- `.cer` 是由 **AGC CA 签发**的证书
- 两者**签发者不同 → 指纹永远不可能相等**

拿指纹去比，结论永远是"不配套"，而这个结论是错的。原话很贴切：
这是"拿两张不同银行发的身份证比照片尺寸"。

**正确做法：比 SPKI（Subject Public Key Info）公钥。**

同一对密钥派生出的自签名证书与 CA 签发证书，**公钥必须一致**。

```bash
# 证书侧
openssl x509 -in ~/.ohos/config/*.cer -pubkey -noout -outform DER | shasum -a 256

# p12 侧（需密码）
openssl pkcs12 -in ~/.ohos/config/*.p12 -clcerts -nokeys -passin pass:$OHOS_P12_PASSWORD -out /tmp/x.pem
openssl x509 -in /tmp/x.pem -pubkey -noout -outform DER | shasum -a 256
```

两个 sha256 相等 → 配套。

**没有 p12 密码时，本项必须报 `skip`，不许报 `pass`。** 没验就是没验。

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

---

## 7. 不许做的事

- 把 `skip` 说成 `pass`（skip = 没测）
- 因为"UI 正常"忽略 hilog 的 fatal 命中
- 用截图作为"功能可用"的证据（只能证明画面渲染了）
- 先改代码再验证（顺序反了就没有基线，无法判断是修好了还是碰巧）
- 在 `device-verifier` 里自己修代码（它只观测和归因）