# 插件判型：规则与误判反例

> 判型有疑问时读。`scripts/triage_plugins.mjs` 是本文的可执行版本；两者冲突**以脚本为准**。
> 阶段 2 全程只读，判型阶段不许写任何文件。

## 一、这是一条三级判定链，不是四选一

顺序不能换 —— 先排除"不用改的"，再找"别人改过的"，最后才自己写：

```
判定 A：有没有原生实现？（三处并查：platforms 声明 / 原生目录 / 平台接口包）
  ├─ 都没有 ──► T1 纯 Dart（但必须再查 Platform.isXxx 裸分支）
  └─ 命中 ────► 判定 B：生态有没有已适配的鸿蒙版？
                 ├─ 有 ──► T0 换源（零代码生成）
                 └─ 无 ──► 判定 C：鸿蒙有没有对应能力？
                            ├─ 有 ──► T2 生成桥接
                            └─ 无 ──► T3 显式降级
```

**T3 不是"不管了"**。平台确实没有能力时，必须在 Dart/ArkTS 侧显式返回
`not support` 或 `result.error(...)`，不能静默挂起、不能假成功。运行时四态
`PASS / FAIL / UNSUPPORTED / SKIP` 里只有带平台侧显式证据的才能记 `UNSUPPORTED`；
超时、无事件、无回传一律按 `FAIL`（P-24）。

## 二、10 条 NEVER 断言

全部写成可执行断言并配负向单测，见 `triage_plugins.mjs` 的 `NEVER_ASSERTIONS` 表。

| id | 禁止 | 正确做法 |
|---|---|---|
| N1 | 用「包名像已适配」判 T0 | 落到主包 pubspec 的 `platforms.ohos.pluginClass` |
| N2 | 用 atomgit 页面 HTTP 状态判存在 | SPA 对任何 URL 都返 200，必须走 API |
| N3 | 用 pub.dev 的 `platforms` 字段判鸿蒙支持 | 读包内 pubspec 的 `flutter.plugin.platforms.ohos`，或看有无 `ohos/` 目录 |
| N4 | 用 `flutter_<库名>` 找兼容包 | 兼容包命名是 `fluttertpc_<库名>` |
| N5 | 用 raw URL 取文件 | 返回的是 SPA HTML，须走 API contents + base64 |
| N6 | 用 `versions` 字段判"最新可用" | 预发布版会排在正式版前 |
| N7 | 用单个组织的检索结果当"生态全貌" | 必须全站搜 |
| N8 | 把"没搜到"等同于"不存在" | 区分三态 `confirmed-exists` / `confirmed-absent` / `unknown`；`unknown` 不得判 T3 |
| N9 | 用候选适配包 `<name>_ohos` 的 platforms 判主包整合式 | 只读**主包自己**的 `platforms.ohos` |
| N10 | 因联邦主包自身没原生代码就判 T3 | surface 提取要落到 `default_package` 子包；子包也空才算真的无原生面 |

**假 T1 防线**（与 N1–N10 同级）：源码目录不可见 ≠ 没有原生实现。
证据不完备时直接标 `unresolved`，不允许落到任何 T 型结论 —— 判 T1 意味着"零改动直接用"，
错的代价是运行期才炸。

## 三、三个实测误判反例

来自第二轮对照测试，三个包**首轮全错，且错的方向都"看起来合理"**：

| 包 | 首轮判定 | 错在哪 | 按错误判定执行的后果 |
|---|---|---|---|
| `url_launcher` | T0 整合式（零改动） | 形态判据读的是**候选适配包**的 platforms，而不是主包的 —— 候选包按定义就有 ohos，于是"整合式"恒成立（N9） | 加了依赖但主包没声明 ohos → 运行时 `MissingPluginException` |
| `shared_preferences` | T0 整合式（零改动） | 同上 | 同上 |
| `image_picker` | T3 无对应能力（降级） | 联邦主包自身没有 `android/`，surface 提取扫了空目录 → 判"无能力"（N10） | 一个完全可适配的插件被写成"鸿蒙没这个能力" |

修正方式是新增 N9 / N10、`detectFederated()`、`resolveNativeDirs()`：
三包分别落到 `T0 unintegrated-union` ×2 与 `T2 联邦子包` ×1，Gate2 零未判定。

## 四、联邦主包的识别条件

两条**同时**成立才是联邦主包（`detectFederated`）：

1. `platforms` 里 android/ios 等条目带 `default_package`（实现委派给别的包）；
2. 主包目录下没有 `android/` 或 `ios/`。

只满足 ① 的仍按普通插件处理，宁漏不误。这个判断之所以要单独抽出来，是因为它在
判定 A / B / C 三个位置都会犯错，且错法各不相同。

## 五、编号纪律（别混两套 T）

`AGENTS.md` 要求编号不跨段复用。这里有两套容易撞车的编号：

- **本文的 T0–T3** = 阶段 2 的**判型结论**（要不要鸿蒙化、怎么改）；
- 对照测试脚手架里另有一套 **T0–T5 接线形态**（T0 主包已预接线 / T1 手工 patch /
  T2 分体接线 / T3 双命名系 / T4 老包放宽 SDK / T5 混合接线），描述的是**样本怎么接进工程**。

后者是测试样本分类，不是判据。写报告时必须写明是哪一套，不要只写"T2"。

## 六、复核命令

```bash
node scripts/triage_plugins.mjs --self-test
node scripts/triage_plugins.mjs --graph .flutter-ohos/project-graph.json --out .flutter-ohos/triage.json
```

`triage.json` 里每条要能回答"为什么判成这个类型"，而不只是看到一个 T 标签；
`unresolved` 必须归零才算 Gate2 通过。T0 之后的三种接线形态见 `dependency-strategies.md`。

## 七、鸿蒙不可达（`T-UNREACH`）：结论，不是"跳过"

判型要求依赖树每个包都有结论，但"要不要鸿蒙化"这个问题**只对鸿蒙构建图里的包成立**。
鸿蒙构建只注册 `platforms` 含 `ohos` 的插件实现，`*_android` / `*_ios` 实现包连同它们
独占的子依赖根本不会进构建图。把这些包按普通插件去判，就会得到一个"要降级"的
`T3` 或一个永远补不上的"待定"，把 Gate 2 卡死（实测 P-81：`path_provider_android`
→`jni_flutter`）。

判定链跑完后，`triage_plugins.mjs` 从**应用直接依赖**出发做一次 BFS：

- 遍历时**跳过**"平台实现包且 `platforms` 不含 `ohos`"的节点（`T-PLAT`），
  被挡住的路径记进 `blockedPaths`；
- 到不了的条目按原判型改判：`T0 / T2 / T2? / T3` → `T-UNREACH`，
  原判型与 `gap`/`blockers` 原样存进 `superseded`，引用链存进 `blockedPath`；
- `T1`（结论与动作都是 no-op）与 `T-PLAT` / `T-NA` **不改类型**，只补
  `ohosReachable: false` 标记 —— 它们的结论本来就不受可达性影响；
- **边不全就不推断**：任一包 `pubspec.yaml` 读不到，或图里没有 `isDirect` 信息，
  整轮不算可达性。缺一条边就可能把整棵子树误判成不可达，而 `T-UNREACH` 是结论，
  判错的代价比"待定"更高。

输出里对应 `reachability: { hasDirectInfo, edgesComplete, edgesMissing,
reachable, reclassified, blocked }`，Gate 2 的 `reason` 会带上
`鸿蒙不可达=N`。复核时先看 `blockedPath`：

```bash
node -e 'const t=require("./.flutter-ohos/triage.json");
t.results.filter(r=>r.type==="T-UNREACH").forEach(r=>console.log(r.package, "<-", (r.blockedPath||[]).join(" → ")))'
```

链上每一跳都必须是"该包的依赖里确实有下一跳"，`T-UNREACH` 才成立；
若链断在应用直接依赖上（说明这个包仍会被鸿蒙构建拉到），它就是真的待办，不许放行。

## 八、适配面审计：T0 判完不等于能用

T0 只回答"生态里有 `xxx_ohos` 适配包"，不回答"它覆盖了主包当前版本多少接口面"。
版本号同样不能当判据（实测：跨 major 可用、同 major minor 落后却缺新 API）。
所以 T0 之后必须跑一次只读审计：

```bash
node scripts/audit_adapter_surface.mjs --project <工程根> --out .flutter-ohos/adapter-audit.json
```

它对比主包与适配包（Dart 侧 + 适配包 `ohos/` 原生侧）的接口面：
`PlatformInterface` 子类、`abstract base class`、MethodChannel / BasicMessageChannel /
EventChannel，并把两侧对同一个 platform_interface 包的版本约束求交。五种 verdict：

| verdict | 含义 | 下一步 |
|---|---|---|
| `interface-complete` | 主包暴露的抽象类适配包都有实现 | 可接 T0，进入阶段 3/4 |
| `channel-compatible` | 无抽象类可分，但同名通道一致 | 可接 T0（battery_plus_ohos 实测） |
| `surface-gap` | 缺接口面 | 缺失能力按 T2 自建，或换对齐版本；其余能力可用 |
| `install-blocked` | 两侧依赖约束无交集 | 先解决安装冲突（覆盖/降主包），再谈能力 |
| `unknown` | 无法解析出接口或通道 | **不算通过**，人工读源码补证据 |

`surface-gap` / `install-blocked` / `unknown` 都不得写成"T0 已完成"。
审计只读工程与 pub-cache，不写任何文件（阶段 2 约束）。
