# 基准集功能断言与实际能力

这份报告复核验收基线引用的 2026 年 11 月十轮归档，保留当时的断言状态，并按可核实的行为逐条说明能力范围。

| 历史断言通过 | 原能力可用（限所列行为） | T3 显式降级 | 原能力证据不足 |
|---:|---:|---:|---:|
| 56/56 | 51 | 0 | 5 |

PASS 表示断言通过。判断原操作能否完成，请看「实际执行的功能」。只有验证了 T3 触发条件和降级行为，才填写「T3 降级表现」。破折号表示本项没有对应证据。

「原能力可用」仅限表中写明的行为。看到工具入口只能确认界面呈现。历史外部探针未解析 `expect.textContains`，只依赖该条件的结论保留为证据不足。阅读助手的开发中提示缺少 T3 触发证据。

运行 `node benchmarks/feature-capability-baseline.mjs` 可复算每项结果并查看证据。另见[同一项扫码能力的两种结果](../benchmarks/README.md#扫码对照)，模拟用例不计入历史基线。

## l1_patterns

[功能清单](../benchmarks/features/l1_patterns.json) · [断言归档](../benchmarks/results/bench-run-20261126-l1_patterns/l1_patterns/features.json) · [设备验证](../benchmarks/results/bench-run-20261126-l1_patterns/l1_patterns/verification-report.json) · [流水线](../benchmarks/results/bench-run-20261126-l1_patterns/pipeline.json)

| 断言 | 断言结果 | 能力结论 | 实际执行的功能 | T3 降级表现 |
|---|---|---|---|---|
| F01 | PASS | 原能力可用 | 显示首页标题与创建型、结构型、行为型分类卡片 | — |
| F02 | PASS | 原能力可用 | 首页控件树达到 40 个节点 | — |
| F03 | PASS | 原能力可用 | 分类卡片显示包含 patterns 的数量文案 | — |
| F04 | PASS | 原能力可用 | 打开 Abstract Factory 详情，显示标题与博客入口 | — |
| F05 | PASS | 原能力可用 | 同时显示 Class diagram 和 Widgets showcase | — |
| F06 | PASS | 原能力可用 | 从 Abstract Factory 详情返回后恢复三类分类卡片 | — |
| F07 | PASS | 原能力可用 | 打开 Builder 详情，显示标题与博客入口 | — |
| F08 | PASS | 原能力可用 | 从 Builder 详情再次返回后恢复三类分类卡片 | — |

## l1_sidekick

[功能清单](../benchmarks/features/l1_sidekick.json) · [断言归档](../benchmarks/results/bench-20261126-l1_sidekick/l1_sidekick/features.json) · [设备验证](../benchmarks/results/bench-20261126-l1_sidekick/l1_sidekick/verification-report.json) · [流水线](../benchmarks/results/bench-20261126-l1_sidekick/pipeline.json)

| 断言 | 断言结果 | 能力结论 | 实际执行的功能 | T3 降级表现 |
|---|---|---|---|---|
| F01 | PASS | 原能力可用 | 冷启动后显示标题和 Dashboard、Projects、Explore 三个导航项 | — |
| F02 | PASS | 原能力可用 | 显示 Sidekick 和版本 1.1.2 | — |
| F03 | PASS | 证据不足。点击 Projects 后控件树节点数达到阈值，原探针未校验空态文本 | — | — |
| F04 | PASS | 原能力可用 | 显示 FVM Only、Refresh、Add Project 三个按钮 | — |
| F05 | PASS | 原能力可用 | Explore 显示 Releases 和 Master 两个区块 | — |
| F06 | PASS | 证据不足。原探针未执行 Versions 的子串断言 | — | — |
| F07 | PASS | 原能力可用 | 切回 Dashboard 后 Releases 消失，导航项仍在 | — |
| F08 | PASS | 证据不足。归档记录了栏目往返点击，原探针未执行三个页面内容子串断言 | — | — |
| F09 | PASS | 证据不足。点击 Refresh 后控件树节点数达到阈值，数据刷新结果缺少证据 | — | — |

## l1_xiaozhi

[功能清单](../benchmarks/features/l1_xiaozhi.json) · [断言归档](../benchmarks/results/bench-20261126-l1_xiaozhi/l1_xiaozhi/features.json) · [设备验证](../benchmarks/results/bench-20261126-l1_xiaozhi/l1_xiaozhi/verification-report.json) · [流水线](../benchmarks/results/bench-20261126-l1_xiaozhi/pipeline.json)

| 断言 | 断言结果 | 能力结论 | 实际执行的功能 | T3 降级表现 |
|---|---|---|---|---|
| F01 | PASS | 原能力可用 | 冷启动显示消息页、搜索框、空会话提示和底部导航 | — |
| F02 | PASS | 原能力可用 | 切到发现页，显示实用工具标题和四张工具卡 | — |
| F03 | PASS | 证据不足。点阅读助手后显示「阅读助手功能开发中」，归档未验证阅读能力或 T3 触发条件 | — | — |
| F04 | PASS | 原能力可用 | 在搜索框输入 ASCII 文本并读回输入值 | — |
| F05 | PASS | 原能力可用 | 冷重启恢复消息页与空态，旧输入不再显示 | — |

## l2_deer

[功能清单](../benchmarks/features/l2_deer.json) · [断言归档](../benchmarks/results/bench-20261126-l2_deer/l2_deer/features.json) · [设备验证](../benchmarks/results/bench-20261126-l2_deer/l2_deer/verification-report.json) · [流水线](../benchmarks/results/bench-20261126-l2_deer/pipeline.json)

| 断言 | 断言结果 | 能力结论 | 实际执行的功能 | T3 降级表现 |
|---|---|---|---|---|
| F01 | PASS | 原能力可用 | 冷启动显示密码登录、验证码登录、忘记密码和注册入口 | — |
| F02 | PASS | 原能力可用 | 切换到短信登录页，显示获取验证码和未注册提示 | — |
| F03 | PASS | 原能力可用 | 从登录页进入注册页，显示开启账号和获取验证码入口 | — |
| F04 | PASS | 原能力可用 | 从忘记密码入口进入重置密码页，显示确认按钮 | — |
| F05 | PASS | 原能力可用 | 从短信登录页返回密码登录页 | — |
| F06 | PASS | 原能力可用 | 在测试账号路径中提交登录表单后显示店铺审核资料页 | — |

## l2_v2ex

[功能清单](../benchmarks/features/l2_v2ex.json) · [断言归档](../benchmarks/results/bench-20261126-l2_v2ex/l2_v2ex/features.json) · [设备验证](../benchmarks/results/bench-20261126-l2_v2ex/l2_v2ex/verification-report.json) · [流水线](../benchmarks/results/bench-20261126-l2_v2ex/pipeline.json)

| 断言 | 断言结果 | 能力结论 | 实际执行的功能 | T3 降级表现 |
|---|---|---|---|---|
| F01 | PASS | 原能力可用 | 清数据后冷启动显示首页分类、搜索和未登录侧栏 | — |
| F02 | PASS | 原能力可用 | 点击去登录后显示账号登录表单及注册、找回入口 | — |
| F03 | PASS | 原能力可用 | 从登录页按系统返回键恢复首页 | — |
| F04 | PASS | 原能力可用 | 进入搜索页，显示输入框与时间、排序筛选项 | — |
| F05 | PASS | 原能力可用 | 从未登录侧栏进入节点收藏页，显示全部节点入口 | — |
| F06 | PASS | 原能力可用 | 强制停止后冷启显示未登录首页 | — |

## l2_wonderous

[功能清单](../benchmarks/features/l2_wonderous.json) · [断言归档](../benchmarks/results/bench-20261126-l2_wonderous/l2_wonderous/features.json) · [设备验证](../benchmarks/results/bench-20261126-l2_wonderous/l2_wonderous/verification-report.json) · [流水线](../benchmarks/results/bench-20261126-l2_wonderous/pipeline.json)

| 断言 | 断言结果 | 能力结论 | 实际执行的功能 | T3 降级表现 |
|---|---|---|---|---|
| F01 | PASS | 原能力可用 | 首次启动显示引导页标题、页码和 Next | — |
| F02 | PASS | 原能力可用 | 走完三页引导后进入首页，显示主菜单入口和首个奇观 | — |
| F03 | PASS | 原能力可用 | 打开主菜单后显示八个奇观及全局入口 | — |
| F04 | PASS | 原能力可用 | 进入世界历史年表，显示史前时代和时间轴 | — |
| F05 | PASS | 原能力可用 | 进入收藏页，显示已发现进度 0/24 | — |
| F06 | PASS | 原能力可用 | 打开万里长城详情，显示四个分区标签 | — |
| F07 | PASS | 原能力可用 | 强制停止后冷启回首页，引导页未再次出现 | — |

## l2_vernet

[功能清单](../benchmarks/features/l2_vernet.json) · [断言归档](../benchmarks/results/bench-20261128e-l2_vernet-accept/l2_vernet/features.json) · [设备验证](../benchmarks/results/bench-20261128e-l2_vernet-accept/l2_vernet/verification-report.json) · [流水线](../benchmarks/results/bench-20261128e-l2_vernet-accept/pipeline.json)

| 断言 | 断言结果 | 能力结论 | 实际执行的功能 | T3 降级表现 |
|---|---|---|---|---|
| F01 | PASS | 原能力可用 | 冷启动显示 Vernet 语言选择页及 English、Deutsch 选项 | — |
| F02 | PASS | 原能力可用 | 选择 Deutsch 后标题与继续按钮切为德语 | — |
| F03 | PASS | 原能力可用 | 点 Weiter 后语言选择标题退出，控件树仍可达 | — |

## l3_proxypin

[功能清单](../benchmarks/features/l3_proxypin.json) · [断言归档](../benchmarks/results/bench-20261126-l3_proxypin-git-r4/l3_proxypin/features.json) · [设备验证](../benchmarks/results/bench-20261126-l3_proxypin-git-r4/l3_proxypin/verification-report.json) · [流水线](../benchmarks/results/bench-20261126-l3_proxypin-git-r4/pipeline.json)

| 断言 | 断言结果 | 能力结论 | 实际执行的功能 | T3 降级表现 |
|---|---|---|---|---|
| F01 | PASS | 原能力可用 | 关闭更新弹窗后显示首页双标签、代理地址和版本号 | — |
| F02 | PASS | 原能力可用 | 进入工具箱，显示功能入口标签 | — |
| F03 | PASS | 原能力可用 | 进入收藏页，显示收藏空态 | — |
| F04 | PASS | 原能力可用 | 进入历史记录页，显示未保存提示和保存按钮 | — |
| F05 | PASS | 原能力可用 | 点击保存后未保存提示消失，页面显示「记录数 0」 | — |
| F06 | PASS | 原能力可用 | 从侧栏请求入口返回域名列表和全部请求视图 | — |

## l3_gallery

[功能清单](../benchmarks/features/l3_gallery.json) · [断言归档](../benchmarks/results/bench-20261129-l3_gallery-accept/l3_gallery/features.json) · [设备验证](../benchmarks/results/bench-20261129-l3_gallery-accept/l3_gallery/verification-report.json) · [流水线](../benchmarks/results/bench-20261129-l3_gallery-accept/pipeline.json)

| 断言 | 断言结果 | 能力结论 | 实际执行的功能 | T3 降级表现 |
|---|---|---|---|---|
| F01 | PASS | 原能力可用 | 首页同时显示图库卡片和 Material、Cupertino 类别 | — |
| F02 | PASS | 原能力可用 | 点击 Shrine 卡片后显示 SHRINE 页面标题 | — |
| F03 | PASS | 原能力可用 | 返回后重新显示首页图库和类别 | — |

## l4_hybrid

[功能清单](../benchmarks/features/l4_hybrid.json) · [断言归档](../benchmarks/results/bench-20261126-l4_hybrid-run4/l4_hybrid/features.json) · [设备验证](../benchmarks/results/bench-20261126-l4_hybrid-run4/l4_hybrid/verification-report.json) · [流水线](../benchmarks/results/bench-20261126-l4_hybrid-run4/pipeline.json)

| 断言 | 断言结果 | 能力结论 | 实际执行的功能 | T3 降级表现 |
|---|---|---|---|---|
| F01 | PASS | 原能力可用 | ArkTS 宿主中渲染 Flutter 页面和两个按钮，通道状态为未调用 | — |
| F02 | PASS | 原能力可用 | 点击增加计数后由 0 变为 1 | — |
| F03 | PASS | 原能力可用 | 点击调用宿主通道后显示 ArkTS 返回值 arkts-l4-host | — |
