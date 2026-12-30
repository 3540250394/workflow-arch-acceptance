# workflow-arch-acceptance

一个给 AI Agent 用的 Skill：**验收工作流 / Agent 引擎的架构主张，不验收代码写得好不好。**

不看你代码里有没有那个函数、有没有那段注释，只看它真跑起来有没有那个行为。拿不到运行时证据 = 不过。

## 为什么它不是单元测试

单元测试测单个函数：给输入看返回值，时间、磁盘、子进程、并发统统 mock 掉。而架构主张恰恰活在被 mock 掉的那部分：

- 进程被 `kill -9` 之后重启，能不能从落盘状态接着跑
- 两个分支是不是真的同时活着，还是偷偷排队
- 人点了"拒绝"，是不是真一个字都没干

这些不启动进程、不真杀进程、不真等时间，就看不见。单元测试全绿，"假装 fan-out"的实现照样能骗过它。

它是验收测试 / 契约测试 + 一点混沌工程 + 一道闸门：拿不到运行时证据就 BLOCKED，不合格就非 0 退出。

## 能测什么：12 条思想维度

图内派生边界、真 fan-out / fan-in、失败分支隔离、循环退出、跨进程恢复、重复投递与副作用、HITL 暂停/恢复/拒绝、轮数终止、停滞终止、重置终止、任务观测、性能与稳定性。

## 判级与退出码

| 判定 | 含义 | 退出码 |
|---|---|---|
| `PASS` | 全绿 | 0 |
| `CONTRACT_FAIL` | 有证据，但行为和主张不符 | 1 |
| `IDEA_BLOCKED` | 拿不到运行时证据（BLOCKED / SKIP / 没跑） | 2 |
| `STRESS_FAIL` | 契约过线，但重复跑 / 负载下抖动 | 4 |
| — | 找不到执行器或结果解析失败 | 3 |

## 用法

```bash
# 有契约文件（自动在项目里找 *.contract.*）
node scripts/arch_gate.mjs --project /path/to/engine

# 接真实引擎适配器
node scripts/arch_gate.mjs --project /path/to/engine --adapter ./adapter.mjs

# 没有契约，走 e2e 黑盒
node scripts/arch_gate.mjs --project /path/to/engine --run "node e2e-acceptance.mjs"

# 读现成结果
node scripts/arch_gate.mjs --project /path/to/engine --input result.json

# 查抖动
node scripts/arch_gate.mjs --project /path/to/engine --run "node e2e-acceptance.mjs" --repeat 5
```

跑完生成 `arch-acceptance-report.md`：每条挂掉的 case 给出原话、这条在考什么、修法方向。喂给改代码的 Agent，改完重跑，循环到全绿。

执行器输出格式（认三种形状）：

```json
{"cases":[{"id":"F01","title":"真 fan-out","status":"PASS","reason":""}]}
```

## 仓库结构

```
SKILL.md                      Skill 本体（Agent 加载这个）
scripts/arch_gate.mjs         判定闸门：归一化结果、分级、生成修复工单
references/e2e-playbook.md    没有契约时怎么写 e2e 执行器
references/contract-cases.md  12 条契约的写法参考
```

## 安装

把整个文件夹放到你的 Agent 的 skills 目录即可（如 `workspace/.user_skills/`）。只依赖 Node 18+，无第三方依赖。

## License

MIT
