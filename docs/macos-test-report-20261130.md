# macOS arm64 全链路测试报告（2026-11-30）

> 主机：macOS 15.4.1 / arm64；DevEco Studio `/Applications/DevEco-Studio.app`；
> 设备：官方 OHOS 模拟器 `127.0.0.1:5555`（OpenHarmony 7.0.0.105 / API 26）；
> Flutter：`3.50.0+ohos-1.3.2`（文档基线；另在 `3.50.0+ohos-1.0.0` 上复现同一 AOT 问题）。
> 执行人：Codex。所有命令均在仓库根执行。
> 2026-11-30 下午补测：AGC 授权完成后 auto-sign 成功写入 `signingConfigs`，signed debug 链路
> 与签名自洽校验均通过；release 仍受上游 AOT 工件限制。

## 1. 结论

| 项目 | 结果 | 证据 |
|---|---|---|
| `doctor.mjs` | 31 项，27 pass / 3 warn / 0 fail，Gate 1 open | 本报告 §2 |
| `selftest_all.mjs` | 35 脚本 / **1106 条断言** / 0 失败 | `/tmp/post-rebase-selftest.json` |
| `run_evals.mjs` | 14/14 PASS | `/tmp` 实跑 |
| `export_templates.mjs --check` | 0 missing / 0 drifted / 0 extra | `/tmp` 实跑 |
| `benchmark_audit.mjs --yaml` | 0 problems | `/tmp` 实跑 |
| `acceptance_scorecard.mjs` | 100% / allAchieved=true | 历史验收结果未受本轮探测污染 |
| `flutter build hap --debug` | **成功（signed，143MB debug HAP）** | §3 |
| 模拟器安装 / 冷启 / 进程存活 / 控件树 | **9 pass / 0 fail / 2 skip；V2b 通过** | `verify_device` Gate4 open |
| 应用内功能探针（signed debug，移动端 smoke） | **3/3 PASS** | `benchmarks/_cache/macos-probes-20261130/app-probe-smoke/features.json` |
| `flutter build hap --release` | 签名成功，但 **`libapp.so` 是 x86-64** | §4；构建期已由 S4 检查拦下 |
| 正式签名链路 | **已打通**（AGC 授权后 auto-sign 写入 signingConfigs） | §3 |

## 2. 环境体检

```bash
PATH="$HOME/fvm/versions/nutpi/3.50.0+ohos-1.3.2/bin:$PATH" \
  node .agents/skills/flutter-ohos-expert/scripts/doctor.mjs --project .
```

结果：`total=31 pass=27 warn=3 fail=0 criticalFailed=[] gateOpen=true`；
Flutter 识别为 `3.50.0+ohos-1.3.2 / Dart 3.14.0`，OHOS har 的 debug/release 均齐全，
下载 URL 无双重编码，`SemanticsRole.slider` 已包含。

## 3. signed debug 链路（已打通）

AGC 授权完成后，auto-sign 在 `ohos/build-profile.json5` 写入 `signingConfigs`，后续构建直接复用：

```bash
cd benchmarks/_cache/l1_patterns
flutter build hap --debug --no-tree-shake-icons
# ✓ Built build/ohos/hap/entry-default-signed.hap (143MB)
```

启动后无 `CreateRootIsolate` / snapshot 架构错误；`verify_device` 结果：
**9 pass / 0 fail / 2 skip，V2b 通过并等价替代 V2，Gate4(device) 打开**
（V1/V3/V4/V5/V5b/V6/V7/V8 + V2b）。

signed debug 探针（移动端 smoke，3 条）：

```bash
node "$SKILL_DIR"/scripts/e2e_app_probe.mjs --project benchmarks/_cache/l1_patterns \
  --features /tmp/l1_patterns-macos-smoke.json --apply --run --build --debug \
  --flutter "$HOME/fvm/versions/nutpi/3.50.0+ohos-1.3.2/bin/flutter" \
  --device 127.0.0.1:5555 \
  --hdc /Applications/DevEco-Studio.app/Contents/sdk/default/openharmony/toolchains/hdc
```

结果：F01（移动端双行标题 + 三张分类卡）、F02（控件树 ≥40）、F03（含 `patterns`）
全部 PASS，`ratio=1`，产物为 `entry-default-signed.hap`。

> `--no-codesign` 仍可用于无 AGC 场景；模拟器能装 unsigned，但 V2b 会失败，不能宣称 Gate4 打开。

> 桌面版 `benchmarks/features/l1_patterns.json`（8 条）在手机模拟器上只有 2/8：
> 标题是两行 `Flutter\nDesign Patterns`，且手机主菜单只有分类卡、模式名在二级页。
> 这是清单与形态绑定，不是应用回归，见 P-295。

## 4. release AOT 阻塞（上游工件，签名已不影响）

`flutter build hap --release --no-tree-shake-icons` 在 AGC 授权后能成功产出
`entry-default-signed.hap`（33.9MB），但解包后：

```bash
unzip -p build/ohos/hap/entry-default-signed.hap libs/arm64-v8a/libapp.so > /tmp/libapp.so
file /tmp/libapp.so
# ELF 64-bit LSB shared object, x86-64, ...
```

`libflutter.so` 是 AArch64，`libapp.so` 却是 x86-64；安装后启动仍会报快照架构不匹配。
`build.mjs` 的 S4 后置检查会直接判红；检查覆盖所有 `arm64-v8a/app.so`（不能按 mtime
过滤，增量构建会复用旧 x86-64 app.so 并重新打包）。

设备启动日志：

```text
CreateRootIsolate failed: Snapshot not compatible with the current VM configuration:
the snapshot requires '... x64 macos ...' but the VM has '... arm64 ohos ...'
```

根因：`3.50.0+ohos-1.0.0 / 1.3.2 / 1.3.3` 的
`bin/cache/artifacts/engine/ohos-arm64-release/darwin-x64/gen_snapshot` 是 x86_64 Mach-O，
且不接受 `--target_arch=arm64`。通用 arm64 `gen_snapshot` 虽能产出 AArch64 ELF，
但快照版本哈希与 OHOS `libflutter.so` 不一致（`expected b754… found 6b95…`），不能替换。

防护：`build.mjs` 在 S4 成功后检查本轮生成的
`.dart_tool/flutter_build/**/arm64-v8a/app.so` 的 ELF `e_machine`；
x86-64 直接判 S4 失败，nextAction 指向「更换同架构引擎工件」，不再指向 `parse_errors`。
见 P-293、B43/B46。

## 5. 其他实测缺陷与修复

| 编号 | 缺陷 | 修复 |
|---|---|---|
| P-292 | `signingConfigs: []` 时 AGC 登录打开浏览器，build 挂 15 分钟 / test 挂 25 分钟 | `run({ abortOn })` + build/e2e 快速中止；3–6s 返回；`--no-codesign` 仅编译 |
| P-293 | macOS arm64 release 的 `libapp.so` 是 x86-64 | S4 AOT 架构检查；debug/JIT 用于功能验证 |
| P-294 | 模拟器接受 unsigned，但 V2b 仍失败 | 保持 `signedOk=false`，不宣称 Gate4 打开 |
| P-295 | 桌面清单套到手机屏只剩 2/8 | 按形态换清单；移动 smoke 3/3 |
| P-296 | `hdc install` 磁盘不足仍 rc=0，`bm dump` 命中旧 bundle，探针跑旧 App | `judgeHdcInstall()` 解析输出；失败不因 bm dump 放行 |

## 6. 证据目录

本轮探测产物放在 `benchmarks/_cache/macos-probes-20261130/`（`_cache` 不进 git、
也不参与验收记分卡），包含：

- `results/bench-20261130-macos-l1_patterns-nocodesign/`：编译通过但 eval 因 unsigned 失败；
- `results/bench-20261130-macos-build-nocodesign/`：l1_ollama 在 1.0.0 SDK 下 `MessageHandler` 缺失；
- `results/bench-20261130-macos-l1_patterns-e2e/`：`flutter test` 被 AGC 登录中止；
- `app-probe-smoke/features.json`、`e2e-app-probe.json`、`run.log`：unsigned debug 移动端 3/3 证据；
- `signed-debug/verification-report.json`：signed debug 设备验证 9 pass / 0 fail / 2 skip，Gate4 open；
- `signed-debug/features.json`、`e2e-app-probe.json`、`probe-run.log`：signed debug 移动端 3/3 证据。

## 7. 未完成项（如实记录）

- macOS arm64 上 **release 正式验收未完成**：受上游 `gen_snapshot` 工件限制；需 arm64 OHOS
  主机或修复后的 arm64 引擎工件。**签名已不是阻塞项**。
- 桌面 8 条功能清单未在 macOS 手机模拟器上重跑：形态不匹配，已有 3/3 signed 移动 smoke
  替代；桌面形态仍需 HarmonyOS PC 或桌面窗口环境。
- `devecocli signature generate` 仍报区域限制；本次签名是 flutter auto-sign 通过浏览器
  AGC 授权写入的，不依赖 devecocli。
