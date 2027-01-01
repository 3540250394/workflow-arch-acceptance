---
name: workflow-arch-acceptance
description: 工作流/Agent 引擎的架构验收发布闸。用真实运行取证（契约适配器或 e2e 黑盒，CLI/HTTP/进程级），按 PASS / CONTRACT_FAIL / IDEA_BLOCKED / STRESS_FAIL 判级，只有本次新鲜证据全绿且压力档明确测过才允许签发布；证据拿不到、结果不新鲜、必跑面缺失一律阻断，并输出可复跑的修复工单。用户提到架构验收、架构契约、思想压测、契约测压、e2e 验收、发布闸、fan-out/fan-in、崩溃恢复、HITL、轮数/停滞/重置终止条件、工作流引擎压测、抖动复跑，或让 AI 自己修架构 bug 时使用。不绑定任何单一项目。
---

# 工作流架构验收（发布闸）

一句话：**不看代码写没写，看跑起来有没有那个行为；证据拿不到 = 不过，证据不新鲜 = 没证据。**

## 它验什么，不验什么

| | workflow-arch-acceptance（本技能） | verify-&lt;app&gt;（用户面验证技能） |
|---|---|---|
| 主张 | 引擎有没有兑现某条**架构承诺** | 后来的 Agent 能不能**从外部驱动真实应用并取证** |
| 典型问题 | fan-in 会不会串台、kill -9 后能不能续跑 | 能不能从空数据目录启动、doctor 判不判得准可用性 |
| 结果形态 | 判级 + 修复工单 + 基线 | verify-&lt;app&gt;/ 目录 + 证据 + Gotchas |

两条不互签：斜杠命令能切换模型，不等于并行分支收拢不串台；证明了崩溃恢复，也不等于别人能从空目录把应用拉起来。共用的是 `{cases:[{id,title,status,reason,evidence}]}` 这套证据语言和退出码语义，不是各自的 PASS。

互喂方式：verify 把已验证的启动参数、隔离目录、实例句柄、观测方法交给 arch 当驱动配方；arch 把复现路径和已证实的坑回填进 verify 的 Gotchas。谁先跑都行，已有可靠契约执行器时不强制排序。

## 两种取证方式

1. **契约适配器**（强证据）：项目里有 `*.contract.mjs` / `architecture.contract.*` 时，按它的 adapter 接口接真实引擎跑，采运行时观测。
2. **e2e 黑盒**（同样合法）：没有契约就从外面驱动——spawn CLI、调 HTTP、起子进程、真杀进程、读写状态目录/日志/事件流。

**唯一不认的**：源码里搜到关键词、函数名、注释、接口声明。

## 通用验收矩阵（12 条思想维度）

| # | 维度 | 要看到的行为 |
|---|---|---|
| 1 | 图内派生边界 | 只有图内节点能被派生，图外请求被拒，同节点不重复提交 |
| 2 | 真 fan-out / fan-in | 真并行、等齐才收、逆序完成不串台 |
| 3 | 失败分支 | 单分支失败有独立错误栈，不连坐整图（按策略熔断/重试/跳过） |
| 4 | 循环退出 | 显式预算/条件退出，能给出退出 reason |
| 5 | 跨进程恢复 | 硬杀后重启，从落盘状态接着跑，不从头重来 |
| 6 | 重复投递与副作用 | 重复消息幂等，副作用次数可核对，结果不确定时不自动重放 |
| 7 | HITL 暂停、恢复与拒绝 | 暂停不占资源、可恢复；拒绝就是拒绝，不触发动作 |
| 8 | 轮数终止 | round_limit 独立计数、独立终止 |
| 9 | 停滞终止 | stall_limit 独立判定，不误杀活跃任务 |
| 10 | 重置终止 | reset_limit 独立计数，重置 ≠ 终止 |
| 11 | 任务观测 | 全生命周期事件可复盘：事件 id 不重复、terminal 事件带 reason、指标可读 |
| 12 | 性能与稳定性 | 并发不塌、长跑不泄漏、重复跑不抖 |

## 五条硬闸

这是这个技能的全部牙，缺一条就退化成"跑个脚本看颜色"。

1. **新鲜度**。`--run` 由 gate 亲自 spawn，进程活着本身就是本次运行的证明（执行器若上报 `runId` 必须与注入的 `ARCH_RUN_ID` 一致，不一致视为串了别处的运行）。`--input` 只能靠时间窗口：`startedAt` 距今不得超过 `--max-age`（默认 300 秒）。旧结果永远不签 PASS，`--allow-stale` 只是"允许你看明细"，不是"允许它算证据"。
2. **必跑面**。用 `--expected` 或冻结基线声明本轮必须交证据的 ID。缺一条就是 BLOCKED，不是"这轮没跑就算了"。没冻结也没声明时，gate 用各轮并集，并在报告里标注"未冻结（非发布依据）"。
3. **证据**。`--require-evidence` 下每条 PASS 必须带 `evidence`，没有就判 BLOCKED——顺手绿了但不留证据，等于没验。证据要能复核：路径、内容摘要或可读的观测记录，放进不会被 cleanup 吃掉的目录。
4. **压力档**。只有显式 `--stress`，或 `--repeat N` 出现跨轮不一致，才归 STRESS_FAIL。没跑压力档就在报告里写"未测"，不许把一次基础 PASS 说成"稳定"。
5. **契约冻结**。`--freeze` 把 ID、标题、契约文件摘要冻进 `<project>/arch-acceptance-baseline.json`。之后 ID 消失判 BLOCKED，摘要变了判 CONTRACT_FAIL；确属合法改动才 `--accept-contract-change`，它会写回基线，而不是每轮无脑加参数。断言和它自己的摘要同时被改，不算防降标。

## 怎么跑

```powershell
node "<本技能目录>\scripts\arch_gate.mjs" --project "<项目目录>" --run "<执行器命令>" --require-evidence --stress --repeat 3
```

常用组合：

| 场景 | 命令 |
|---|---|
| 先看有没有资格 | `--run "<cmd>" --require-evidence` |
| 出首次发布基线 | `--run "<cmd>" --require-evidence --freeze` |
| 发布前完整闸 | `--run "<cmd>" --require-evidence --stress --repeat 5 --require-baseline` |
| 回归只跑几条 | `--expected "G01,G02,P01" --run "<cmd>"` |
| 直接跑契约 | `--contract <file> [--adapter <adapter>]` |
| 回溯分析旧结果 | `--input <result.json> --allow-stale`（只出明细，永不 PASS） |

机读输出加 `--json <file>`，形状见下，可以喂给别的技能或 CI。

## 判级与退出码

| 码 | 判级 | 含义 |
|---|---|---|
| 0 | PASS | 本次新鲜证据齐全，必跑面无缺，契约未变；压力档另看报告 |
| 1 | CONTRACT_FAIL | 有证据，但行为和主张不符；或契约摘要未经批准就变了 |
| 2 | IDEA_BLOCKED | 拿不到证据：没跑、不新鲜、必跑面缺、PASS 无证据、要求基线但没有 |
| 3 | 执行器错误 | 找不到执行器、起不来、吐不出 JSON、输出不符合契约——**不是应用不合格** |
| 4 | STRESS_FAIL | 基础契约过了，但抖动，或显式压力档下 FAIL |

优先级：3 立刻退出；2 压过一切（没证据就别谈行为）；压力档 FAIL 归 4，基础档 FAIL 归 1。

## 执行器输出契约

```json
{
  "runId": "可选，gate 会注入 ARCH_RUN_ID 供你对账",
  "startedAt": "2027-01-01T12:00:00.000Z",
  "appVersion": "可选，被测版本",
  "cases": [
    {
      "id": "G02",
      "title": "真 fan-out：两分支有重叠",
      "status": "PASS | FAIL | BLOCKED",
      "reason": "挂的时候写第一个不满足项的原话",
      "evidence": ["evidence/G02-peak.txt"],
      "expected": {"peakConcurrent": 2},
      "observed": {"peakConcurrent": 2},
      "sideEffects": {"notifications": 1},
      "durationMs": 1830,
      "assertionHash": "可选，断言版本指纹"
    }
  ]
}
```

`status` 只认 PASS / FAIL / BLOCKED。BLOCKED = 拿不到证据，不是通过，也不会被算成"这轮跳过了"。

## 修到绿

1. 按报告逐条改**根因**，不是改断言。报告里每条带"这条在考什么 / 修法方向"。
2. 改完用报告页头那条复跑命令重跑，循环到绿。
3. 同一 case 连续 3 轮同样 reason 还挂着：停手，带矛盾点问人。
4. 全绿后压稳定性：`--stress --repeat 5 --require-evidence`。压不住就仍是 STRESS_FAIL，别自己降参数。

## 边界

- 不改断言来讨好实现；确属断言写错，要指出并说明。
- 负载参数（并发数、重复次数、注入频率）可调，思想标准不可降。
- 超时分开记：执行器自己的超时 ≠ 引擎停滞。没有明确的进度契约，别把 harness 超时写成应用卡死。
- 每条 case 相互隔离：临时数据目录 / 独立端口 / 用完清理。
- 清理只关能核验为本次拥有的资源，不按进程名批杀。
- 报告与基线写进项目目录，属于可复核产物；证据目录独立于被清理的测试数据目录。

## References

- `references/e2e-playbook.md`：e2e 执行器骨架、观测点、Windows 下的管道/PTY 选型探针、崩溃注入与并发验证
- `references/contract-cases.md`：12 条契约 case 的判定要点、常见假实现与修法
