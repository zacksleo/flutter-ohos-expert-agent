# 交付前自检清单

> 由 `AGENTS.md` §五 引用。这里每条都是**命令 + 判据**，不是"应当注意"。
> 任一条红了不许提交。**写完文件不算完成**，只有脚本跑通、真机实跑通过、数字可复跑才算。

## 0. 一条硬规矩

完成度只在**有可执行证据**时上调。三种证据：脚本自检通过 / 真机实跑通过 / 基准项目跑通。
`README.md` 的进度表、`FILES.md` 的断言总数、报告里的百分比，都必须能用本文件的命令复算。
复算不出来的数字，宁可写「无法计算」，不许写一个好看的数 —— 技能自己的数字也要能被重跑验证，
否则和它要消灭的"假通过"是同一类问题。

## 1. 脚本可跑

| # | 命令 | 通过判据 |
|---|---|---|
| 1.1 | `node .deveco/skills/flutter-ohos-expert/scripts/doctor.mjs --project <工程>` | 退出码 0，stdout 是单个合法 JSON，含 `gate` 字段 |
| 1.2 | 对 `scripts/*.mjs` 与 `scripts/shared/*.mjs` 逐个跑 `--self-test` | 每个 `ok=true`（或 `fail=0` 且 `pass=total`），**合计 203 条** |
| 1.3 | `node scripts/benchmark_audit.mjs --yaml benchmarks/projects.yaml` | `problems` 为空 |
| 1.4 | `node scripts/eval_report.mjs --dir <产物目录> --project <工程>` | 三个 `metrics` 各带 `source`；算不出来的显示「无法计算」而不是 0 |

> **1.2 的统计口径**：12 个顶层脚本共 191 条 + `shared/utils.mjs` 12 条 = 203。
> 只 glob 顶层 `*.mjs` 会漏掉 shared，历史上因此同时出现过 199 与 203 两个数。
> 复算命令见 §6。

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
skill = root / '.deveco/skills/flutter-ohos-expert'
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
- `references/pitfall-catalog.md` 只收**真机上亲自踩到并修好**的条目；文末"待验证清单"里的内容不许进正文。
- `references/criteria-sources.md` 每条判据要有：一手依据、第二处独立证据、复现命令、核实日期。
- 报告里不许出现「预计可行」「理论上支持」。

## 5. 交付物卫生

| # | 检查 | 命令 / 判据 |
|---|---|---|
| 5.1 | 不出现外部仓库地址、不写"依赖某 Skill" | 范围限定**交付物**：`grep -rnE 'https?://(github\|gitlab\|gitee\|atomgit)' README.md AGENTS.md .deveco/skills/flutter-ohos-expert/{SKILL.md,FILES.md,references/*.md,scripts/*.mjs,agents/*.md}` 无命中。`docs/` 是评审与存档材料（含课题原文、核实台账），`references/capability-map/api-index/` 是 SDK 注释的自动抽取数据，两者都不进 Skill 包正文，不参与此项 |
| 5.2 | 签名材料不入库 | 查**真实值**而非字段名：`git diff --cached \| grep -nE '(keyPassword\|storePassword).{0,30}[0-9a-f]{32}'` 必须无命中；另人工核一眼有无 `~/.ohos/config` 下的具体文件路径。文档里出现 `certpath` / `storePassword` 字段名或 `~/.ohos/config` 泛称，都不算泄漏 |
| 5.3 | 不留内部审计留痕 | 临时脚本、调试日志、`.flutter-ohos/`、`benchmarks/_cache/` 不进提交；`git status --short` 里不应出现它们 |
| 5.4 | 不加 `.version` | Skill 目录下不得有 `.version`（那是"目录归程序所有"的唯一标记，会被升级删除） |
| 5.5 | `SKILL.md` frontmatter | `name` 必须等于目录名 `flutter-ohos-expert`，`description` 非空。IDE 按目录名建索引再与 frontmatter join，不一致会导致 Skill 从弹窗消失且 CLI 不报错 |
| 5.6 | 阶段 2 只读 | `scan_project.mjs` / `triage_plugins.mjs` 在正常路径下不得写任何文件；判定阶段一旦写文件，"判得对不对"就无法独立复核 |

## 6. 数字复算

```bash
cd .deveco/skills/flutter-ohos-expert/scripts
for f in *.mjs shared/*.mjs; do node "$f" --self-test; done
```

逐个读 JSON 的 `total` / `assertions`，求和必须等于 `FILES.md` 与 `README.md` 写的断言总数。
`benchmark_audit.mjs` 输出的是 `total/pass/fail` 而非 `ok`，统计脚本要兼容这种形状，
否则会把一个全绿的脚本误读成 FAIL。

## 7. 提交

```
<type>: <摘要>
```

`type` 取 `feat` / `fix` / `docs` / `refactor` / `test` / `chore`。
摘要写做了什么，不写「update」这类空话。提交人信息按仓库级 `git config` 取值。
