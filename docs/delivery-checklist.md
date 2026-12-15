# 交付前自检清单

> 由 `AGENTS.md` §五 引用。这里每条都是**命令 + 判据**，不是"应当注意"。
> 任一条红了不许提交。**写完文件不算完成**，只有脚本跑通、真机实跑通过、数字可复跑才算。

## 0. 一条硬规矩

完成度只在**有可执行证据**时上调。三种证据：脚本自检通过 / 真机实跑通过 / 基准项目跑通。
`docs/acceptance-baseline.md` 的进度表、`FILES.md` 的断言总数、报告里的百分比，都必须能用本文件的命令复算。
复算不出来的数字，宁可写「无法计算」，不许写一个好看的数 —— 技能自己的数字也要能被重跑验证，
否则和它要消灭的"假通过"是同一类问题。

## 1. 脚本可跑

| # | 命令 | 通过判据 |
|---|---|---|
| 1.1 | `node .agents/skills/flutter-ohos-expert/scripts/doctor.mjs --project <工程>` | 退出码 0，stdout 是单个合法 JSON，含 `gate` 字段 |
| 1.2 | `node scripts/selftest_all.mjs` | `ok=true` 且 `totalFail=0`；总条数以同次输出的 `totalAssertions` 为准 |
| 1.3 | `node scripts/benchmark_audit.mjs --yaml benchmarks/projects.yaml` | `problems` 为空 |
| 1.4 | `node scripts/eval_report.mjs --dir <产物目录> --project <工程>` | 三个 `metrics` 各带 `source`；算不出来的显示「无法计算」而不是 0 |
| 1.5 | `node scripts/run_evals.mjs` | `ok=true`，14 条用例全 PASS |
| 1.6 | `node scripts/search_ohos_adaptation.mjs --plugin <包> --offline` | 退出码 0，三源均标 `degraded` 且不产出伪造候选 |
| 1.7 | `node scripts/export_templates.mjs --check` | `ok=true`，`missing` / `drifted` / `extra` 均为空；`assets/templates` 与内联模板逐字节一致 |

> **1.2 的口径**：只跑 `selftest_all.mjs`，它是断言总数的**唯一事实源**（内部 spawn 每个脚本的
> `--self-test` 并归一化）。历史上有过 199 / 203 / 240 / 305 / 306 多个互相矛盾的手抄值 —— 因为
> 各脚本输出字段名不同（`assertions` / `total` / `anchors`），人工求和必然漂移。现在文档只引用
> `selftest_all.mjs` 的实跑值，复算命令见 §6。

## 2. 新增/修改的断言有负向单测

- 每条断言构造一个"本应被这条断言拒绝"的输入，断言**必须触发**。
- 变异测试：把一条已修复的历史缺陷改回去，对应断言必须变红。至少抽 1 条执行并记录用的是哪条。
- `--self-test` 全绿但负向单测缺失，仍不许合并。

## 3. 交叉引用无悬空（本清单设立的直接原因）

`FILES.md`、`AGENTS.md`、`agents/*.md`、`README.md` 里出现的每个仓库内路径必须真实存在。
`docs/delivery-checklist.md` 自身曾长期被 `AGENTS.md` 引用却不存在；
`references/` 下另有 4 份文档被 `FILES.md` 与两个子智能体定义引用却未落盘。
清单列了却没交付，比没列更危险 —— 子智能体运行时会真的去读。

复现命令（在仓库根执行，输出 `SUSPENDED=0` 才算通过）：

```bash
python3 - <<'PY'
import re, pathlib
root = pathlib.Path('.')
skill = root / '.agents/skills/flutter-ohos-expert'
docs = [root/'AGENTS.md', root/'README.md', skill/'FILES.md',
        *sorted((skill/'agents').glob('*.md'))]
pat = re.compile(r'`((?:references|docs|scripts|assets|evals|agents|benchmarks)/[^`\s]+)`')
bad = []
for d in docs:
    for m in pat.finditer(d.read_text(encoding='utf-8')):
        rel = m.group(1).rstrip('.,;:')
        if '<' in rel or '>' in rel: continue
        if not ((root/rel).exists() or (skill/rel).exists()):
            bad.append((str(d), rel))
for f, rel in bad: print('SUSPENDED', f, rel)
print('SUSPENDED=%d' % len(bad))
PY
```

> 含 `<...>` 的占位符路径（如 `snapshots/<id>.json`）不参与检查。
> `FILES.md` 里不带路径前缀的相对文件名也不在脚本覆盖面内 —— 所以规矩是：
> **未落盘的文件一律不许以反引号路径写进 `FILES.md`**，改成普通文本并指向 README 进度明细。
> 白名单只列真实存在的文件，这是这份清单存在的意义。

## 4. 编号与知识准入

- 四套编号不跨段复用：`P1`–`P29` 生产侧、`E1`–`E7` 环境侧、`C0`–`C10` 签名链、`CP1`–`CP14` 消费侧；新增从各段最大号往后接。
- `references/pitfall-catalog.md` 的准入：条目必须是**复现过并修好**的，且必须带来源标记 `【真机】`（贴异常栈/hilog）或 `【自检/审计】`（贴可复跑命令 + 实际输出）—— 后者不是降级，"能变成会红的断言"比"真机上偶发一次"更硬。文末"待验证清单"里的内容不许进正文。
  - **强制执行边界**：标记要求从 **P-59 起生效**，由 `selftest_all.mjs` 的 **SA7** 守着（漏标即红）；`P-01…P-58` 是历史欠账，**不许事后凭记忆补标**——那是伪造证据，SA7 反向也会拦。编号连续性由 **SA6** 守（断号/重号即红）。
- `references/criteria-sources.md` 每条判据要有：一手依据、第二处独立证据、复现命令、核实日期。
- 报告里不许出现「预计可行」「理论上支持」。

## 5. 交付物卫生

| # | 检查 | 命令 / 判据 |
|---|---|---|
| 5.1 | 入口文档只允许一个仓库地址（README 的「原仓库」行）、不写"依赖某 Skill" | 约束范围是**面向使用者**的四份入口文档（`README.md`、`AGENTS.md`、`SKILL.md`、`FILES.md`）。判据是一条命令：唯一命中 `https://atomgit.com/zacksleo/flutter-ohos-expert-agent`，且恰好 1 次（0 次=丢了溯源；≥2 次=地址扩散；出现别的 `owner/repo` = 又在教用户去外部仓库取东西）：
```bash
HITS=$(grep -rnoE 'https?://(github|gitlab|gitee|atomgit)\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+' \
  README.md AGENTS.md \
  .agents/skills/flutter-ohos-expert/{SKILL.md,FILES.md})
BAD=$(printf '%s\n' "$HITS" | grep -v 'https://atomgit.com/zacksleo/flutter-ohos-expert-agent$' | grep -v '^$')
test -z "$BAD" && test "$(printf '%s\n' "$HITS" | grep -c .)" = 1 && echo PASS
```
`references/`、`scripts/` 不参与这项：里面的 `atomgit.com` 是**工具行为数据**（组织仓库列表 API、镜像 `insteadOf` 配置、适配包 git 依赖候选），不是让用户去外部仓库拿交付物；`docs/` 是评审与存档材料，`references/capability-map/api-index/` 是 SDK 注释的自动抽取数据，同样不参与 |
| 5.2 | 签名材料不入库 | 查**真实值**而非字段名：`git diff --cached \| grep -nE '(keyPassword\|storePassword).{0,30}[0-9a-f]{32}'` 必须无命中；另人工核一眼有无 `~/.ohos/config` 下的具体文件路径。文档里出现 `certpath` / `storePassword` 字段名或 `~/.ohos/config` 泛称，都不算泄漏 |
| 5.3 | 不留内部审计留痕 | 临时脚本、调试日志、`.flutter-ohos/`、`benchmarks/_cache/` 不进提交；`git status --short` 里不应出现它们 |
| 5.4 | 不加 `.version` | Skill 目录下不得有 `.version`（那是"目录归程序所有"的唯一标记，会被升级删除） |
| 5.5 | `SKILL.md` frontmatter | `name` 必须等于目录名 `flutter-ohos-expert`，`description` 非空。IDE 按目录名建索引再与 frontmatter join，不一致会导致 Skill 从弹窗消失且 CLI 不报错 |
| 5.6 | 阶段 2 只读 | `scan_project.mjs` / `triage_plugins.mjs` 在正常路径下不得写任何文件；判定阶段一旦写文件，"判得对不对"就无法独立复核 |

## 6. 数字复算

```bash
cd .agents/skills/flutter-ohos-expert
node scripts/selftest_all.mjs          # 唯一事实源：读取同次输出的 scripts / totalAssertions
node scripts/export_templates.mjs --check  # assets/templates 与内联模板逐字节一致
node scripts/run_evals.mjs             # 用例集：14/14
```

当前合计 1207 条（totalAssertions=1207）：`selftest_all.mjs` 的 `totalAssertions` 必须等于 `FILES.md` 与 `docs/acceptance-baseline.md` 写的断言总数。
它内部已兼容各脚本不同的输出字段名（`assertions` / `total` / `anchors`）——
**不要再手工 glob 求和**，那是历史上 199/203/240 三个数互相矛盾的根源。

## 6.1 社区适配优先功能的测试方法（四层，从离线到真实换源）

这套功能横跨「联网检索 → 用户决策 → 改 pubspec」，所以测试不能只靠自检。
四层逐级加真实度，**每层都能独立复跑**：

**L1 纯函数自检（离线、秒级，CI 必跑）**

```bash
node scripts/search_ohos_adaptation.mjs --self-test    # 22 条
node scripts/apply_community_override.mjs --self-test  # 20 条
```

| 要验的性质 | 对应断言 |
|---|---|
| 名字像适配 ≠ 适配（N1） | S7（无 ohos 块不判 declared） |
| git 地址必须 HTTPS、SSH 要转 | S10 / S11 |
| 可 git 换源候选优先 | S16 / S17 |
| 有已核实候选必须问用户 | S13 / S14 |
| 未核实候选拒绝换源 | A9 |
| hosted 包（无 git 地址）拒绝 | A12 |
| **无确认不放行**（含 `--confirmed no`、decision-file 不匹配） | A14 / A15 / A16 |
| override 幂等、只留一个同名键 | A2 / A3 |
| 插入顺序不颠倒 | A19 |

**L2 断言有效性（变异测试，离线）**

自检全绿不等于断言有效 —— 必须把缺陷改回去，断言得红。已验两条：

```bash
# 变异 1：utils 自检摘掉 fail 字段 → SA5 必须红（selftest_all --self-test）
# 变异 2：apply 插入点改成 start+1 → A19 必须红（apply --self-test）
# 变异 3：FILES.md 公式改成 121 = 57 + 14 + 19 + 31 → SA9 必须红（selftest_all --self-test）
```

做法：`cp` 备份 → 用编辑器改一处 → 跑自检看是否红 → `cp` 还原 → 再跑确认绿。
不会变红的断言等于没有，不许合并。

**L3 端到端离线（本地临时工程，不碰网络）**

```bash
T=/tmp/apply-e2e; rm -rf "$T"; mkdir -p "$T/proj/.flutter-ohos"
printf 'name: demo_app\nenvironment:\n  sdk: ">=3.0.0 <4.0.0"\ndependencies:\n  flutter:\n    sdk: flutter\n  connectivity_plus: ^6.0.0\n' > "$T/proj/pubspec.yaml"

# ① 未确认：必须只出计划，pubspec 逐字不动
node scripts/apply_community_override.mjs --project "$T/proj"
#    期望 applied=false, confirmationRequired=true；grep dependency_overrides pubspec 应无命中

# ② 用户选「否」：只写决定记录，不改 pubspec
node scripts/apply_community_override.mjs --project "$T/proj" --decline
#    期望 decision=decline, nextAction 指向 gen_bridge

# ③ 用户确认：写入 git override + 备份 + provenance
node scripts/apply_community_override.mjs --project "$T/proj" --confirmed yes --verify-remote
#    期望 applied=true, action=inserted；pubspec 出现 dependency_overrides；backups/ 有 .bak

# ④ 幂等：再跑一次必须 unchanged、不再备份
node scripts/apply_community_override.mjs --project "$T/proj" --confirmed yes

# ⑤ 回滚：用输出的 rollback 命令恢复，pubspec 应回到①的状态
```

**L4 真实检索（联网，验三源可用性）**

```bash
node scripts/search_ohos_adaptation.mjs --plugin connectivity_plus --out /tmp/search-out
# 逐源看 evidence：pub.dev 应 200；atomgit 组织列表应 200（0 候选是真实结果）；github 可能 403
```

判据：**任一源失败必须 `degraded=true` 且不产出伪造候选**。github 未认证限速 10 次/分，
连跑几次就会 403 —— 这是预期行为，不是 bug；重点看它有没有如实标注而不是编造候选。

### 6.2 L5 端到端集成测试（必须跑真实工程，不能只跑合成目录）

这一层存在的唯一理由：**L1–L4 全绿仍然漏掉了三个真缺陷**。
它们的共同特征是「单测造的形状 ≠ 真实产物的形状」，合成小目录永远照不出来。

| 真实缺陷 | 单测为什么照不出 | 症状 |
| --- | --- | --- |
| `scan_project.mjs` 里一行死代码 `walk(hostDir,{filter:()=>false})`，对 pub-cache 每个依赖包各遍历一次目录 | 单测用合成小目录，没有 538+478 个 pub-cache 包 | 真实工程 263MB 时 scan 静默卡死 >60s 无输出，被判超时（修复后 180s → 2.2s） |
| `search_ohos_adaptation.mjs` 读 `p.name`，但 triage.json 的包名字段是 `package` | 单测造的是 `{name:...}` | community 阶段在 10 个真实目标上恒得空数组，rc=2 假失败 |
| `run_pipeline.mjs` 退出码恒为 `accept?0:1`，而 `accept` 只在 eval 跑过时才可能真 | 单测只测子脚本，没有"分段跑"这个编排形态 | 4 阶段全 pass、`failed:[]` 却 exit=1，集成脚本把"完全正常"读成"失败" |

**跑法（分段跑，先便宜后贵；`--offline` 让 community 不联网）**

```bash
SK=.agents/skills/flutter-ohos-expert/scripts

# ① 最便宜：确认工具链与工程判定，10 秒内出结果
node $SK/run_pipeline.mjs --project benchmarks/_cache/l1_ollama --id l1_ollama \
  --results /tmp/itest --only doctor,scan --keep-going

# ② 加 triage（真实工程 60-80 秒，靠 pub get + 依赖图）
node $SK/run_pipeline.mjs ... --only doctor,scan,triage,community --offline --keep-going

# ③ 加 patch + eval，此时 eval 真跑过，退出码走 accept 分支
node $SK/run_pipeline.mjs ... --only doctor,scan,triage,community,patch,eval --offline --keep-going
```

**实测基线（l1_ollama，263MB / 140 个依赖，2026-11-11 本机）**

| 阶段 | 耗时 | gate |
| --- | --- | --- |
| doctor | 7.2s | Gate 1 open |
| scan | 2.2s | — |
| triage | 72.3s | Gate 2 open |
| community | 0.1s（`--offline`） | — |
| patch | 1.2s | Gate 3 |
| eval | 0.1s | accept=true，完备度 100.0%（15/15） |

**必须核对的四件事（缺一条这次集成测试就白跑）**

1. **退出码两个方向都对**。全过 → 0；任一阶段失败 → 1。
   用 `--only` 分段跑时 eval 不存在，`accept` 恒 false —— 曾经因此 4 阶段全 pass 却 exit=1。
   验证要双向做：正向跑一遍确认 `exit=0`，再故意传 `--flutter-bin /nonexistent` 确认 `exit=1`
   且 `failed:['doctor']`。**只测正向等于没测**：修好后"永远返回 0"也能过正向。
2. **真实工程的阶段耗时**。scan 应在秒级；若到分钟级，先怀疑对 pub-cache 的重复遍历。
3. **产物里的目标数要和 triage 对得上**。community 的检索目标 = triage 里 T2 + T3 的数量
   （l1_ollama：5 + 5 = 10）。数不对就说明字段名或类型白/黑名单写错了。
   —— 这条曾把 10 误扩成 44（把 34 个 T-PLAT 平台实现包也搜了），靠肉眼核对目标数才发现。
4. **`missingArtifacts` 必须为空**。阶段 rc=0 但产物没落盘，是比失败更隐蔽的问题。

**跑完别只看 summary，要实际打开产物**

```bash
# 阶段清单与结论
node -e "const p=require('/tmp/itest/pipeline.json');console.log(p.summary)"
# community 到底搜了哪些包（验证字段名 bug 是否复发）
node -e "const c=require('/tmp/itest/l1_ollama/community-adaptation-search.json');
  console.log(c.results.map(r=>r.plugin).join(', '))"
```

> 注意 `pipeline.json` 写在 `--results` 那一层，各阶段产物写在 `--results/<id>/` 下，
> 不是同一个目录。路径猜错会得到"文件不存在"而不是"内容不对"，容易误判成没产出。

## 7. 提交

```
<type>: <摘要>
```

`type` 取 `feat` / `fix` / `docs` / `refactor` / `test` / `chore`。
摘要写做了什么，不写「update」这类空话。提交人信息按仓库级 `git config` 取值。
