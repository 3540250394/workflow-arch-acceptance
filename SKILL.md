---
name: workflow-arch-acceptance
description: 通用工作流/Agent 引擎的架构验收与测压。用真实运行（契约适配器或 e2e 黑盒，CLI/HTTP/进程级）给架构主张取证，按"思想不达标就判死"分级 PASS / CONTRACT_FAIL / IDEA_BLOCKED / STRESS_FAIL，输出修复工单让 AI 改代码再跑直到过；可压性能、并发、崩溃恢复与抖动。用户提到架构验收、架构契约、思想压测、契约测压、e2e 验收、fan-out/fan-in、崩溃恢复、HITL、轮数/停滞/重置终止条件、工作流引擎压测，或让 AI 自己修架构 bug 时使用。不绑定任何单一项目。
---

# 工作流架构验收与测压（通用）

一句话：**不看代码写没写，看跑起来有没有那个行为。证据拿不到 = 不过。**

## 适用对象

任何工作流 / Agent 引擎项目：Node CLI、HTTP 服务、库、Python 程序都行。唯一要求：能从外部驱动它，并能看到它的行为。

## 两种取证方式（都认；优先运行时证据，e2e 黑盒同样合法）

1. **契约适配器**（强证据）：项目里有 `*.contract.mjs` / `architecture.contract.*` 一类验收契约时，按它的 adapter 接口接真实引擎跑，采 `verify(observed)` 的运行时观测。
2. **e2e 黑盒**（也合法）：没有契约就从外面驱动——spawn CLI、调 HTTP、起子进程、真 `kill -9`、读写状态目录/日志/事件流——拿黑盒行为当证据。

**唯一不认的**：源码里搜到关键词、函数名、注释、接口声明。那不算证据。

## 通用验收矩阵（12 条思想维度）

| # | 维度 | 要看到的行为 |
|---|---|---|
| 1 | 图内派生边界 | 只有图内节点能被派生，图外请求被拒，同节点不重复提交 |
| 2 | 真 fan-out / fan-in | 真并行、等齐才收、逆序完成不串台 |
| 3 | 失败分支 | 单分支失败有独立错误栈，不连坐整图（按策略熔断/重试/跳过） |
| 4 | 循环退出 | 显式预算/条件退出，能给出退出 reason |
| 5 | 跨进程恢复 | `kill -9` 后重启，从落盘状态接着跑，不从头重来 |
| 6 | 重复投递与副作用 | 重复消息幂等，副作用次数可核对，结果不确定时不自动重放 |
| 7 | HITL 暂停、恢复与拒绝 | 暂停不占资源、可恢复；拒绝就是拒绝，不触发动作 |
| 8 | 轮数终止 | round_limit 独立计数、独立终止 |
| 9 | 停滞终止 | stall_limit 独立判定，不误杀活跃任务 |
| 10 | 重置终止 | reset_limit 独立计数，重置 ≠ 终止 |
| 11 | 任务观测 | 全生命周期事件可复盘：事件 id 不重复、terminal 事件带 reason、耗时等指标可读 |
| 12 | 性能与稳定性 | 并发不塌、长跑不泄漏、重复跑不抖 |

## 流程

1. **认项目**：读 `package.json` / 入口 / 已有测试 / 已有契约（搜 `*.contract.*`、`*architecture*`、`*e2e*`）。
2. **有执行器就跑，没有就写**：契约或 e2e 执行器都没有 → 按 `references/e2e-playbook.md` 写一个，每条维度至少一个 case，统一输出 JSON 给 gate。
3. **过 gate 判级**：
   ```powershell
   node "<skill 目录>\scripts\arch_gate.mjs" --project "<项目目录>" --run "<执行器命令>" --repeat 3
   ```
   也可 `--contract <契约文件> [--adapter <适配器文件>]` 直接跑契约；也可 `--input <结果.json>` 读现成结果。
4. **看退出码**：`0` PASS，`1` CONTRACT_FAIL，`2` IDEA_BLOCKED，`4` STRESS_FAIL，`3` 找不到执行器。
5. **没过就修**：按生成的报告（默认 `<项目目录>/arch-acceptance-report.md`）逐条改根因 → 重跑 → 直到全 PASS。同一 case 连续 3 轮同样 reason 还挂着：停手，把矛盾点交给人。
6. **全 PASS 进压力层**：`--repeat 5` 查抖动；再给 e2e 执行器加并发/长跑负载。抖动或压不住 → STRESS_FAIL。

## 判级规则

- **IDEA_BLOCKED**（退出码 2）：没有运行时证据（BLOCKED / SKIP / 没跑）→ 最高阻断，别再谈性能。
- **CONTRACT_FAIL**（退出码 1）：有证据，但行为和主张不符。
- **STRESS_FAIL**（退出码 4）：契约过线，但重复跑 / 负载下不稳定。
- **PASS**（退出码 0）：全绿。

## 执行器统一输出格式

gate 认这几种 JSON 形状（有哪个用哪个）：
```json
{"cases":[{"id":"F01","title":"真 fan-out","status":"PASS|FAIL|BLOCKED","reason":"..."}]}
```
原生契约的 `{ok, rows:[{id,status,title,reason}]}` 也直接认。

## 边界

- 不许改断言来讨好实现（除非能指出断言写错，并说明）。
- 负载参数（并发数、重复次数、注入频率）可调；思想标准不可降。
- 超时要区分开：执行器自己的超时 ≠ 引擎停滞。
- 每条 case 相互隔离：临时目录 / 独立端口 / 用完清理。

## References

- `references/e2e-playbook.md`：通用 e2e 执行器骨架、观测点、崩溃注入与并发验证做法
- `references/contract-cases.md`：参考案例（一个真实项目的 12 条架构契约，可当模板照抄）
