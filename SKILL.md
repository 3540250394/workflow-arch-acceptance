---
name: agent-behavior-acceptance
description: Agent 运行时 / 工作流引擎的行为验收发布闸。它不评审架构、不读代码结构、不管代码风格和单测覆盖率，只看它真跑起来有没有那个行为。用真实运行取证（项目契约、适配器、或黑盒 e2e），按 PASS / CONTRACT_FAIL / IDEA_BLOCKED / STRESS_FAIL 判级，只有本次新鲜证据齐全、必跑面无缺、压力档明确测过才签发布，并给出可复跑的修复工单。用户提到行为验收、运行时验收、架构承诺验收、契约测压、思想压测、e2e 验收、发布闸、fan-out/fan-in、崩溃恢复、HITL、轮数/停滞/重置终止条件、抖动复跑，或要让 AI 自证"真的有那个行为"时使用。不绑定任何单一项目。
---

# Agent 行为验收（发布闸）

一句话：**不看代码写没写，看跑起来有没有那个行为；证据拿不到 = 不过，证据不新鲜 = 没证据。**

名字里没有 "arch"，是故意的：它不评审设计、不读源码结构，只验收运行时行为。你嘴上说的和你跑出来的，必须是同一件事。

## 它验什么，不验什么

| | 本技能 | verify-&lt;app&gt;（用户面验证技能） |
|---|---|---|
| 主张 | 引擎有没有兑现某条**行为承诺** | 后来的 Agent 能不能从外部驱动真实应用并取证 |
| 典型问题 | fan-in 会不会串台、硬杀后能不能续跑 | 能不能从空目录启动、doctor 判不判得准可用性 |
| 结果形态 | 判级 + 修复工单 + 基线 | verify-&lt;app&gt;/ 目录 + 证据 + Gotchas |

不管的事：代码风格、单元测试覆盖率、变量命名、目录分层。两条不互签 PASS，共用的是证据语言（`{cases:[{id,title,status,reason,evidence}]}`）和退出码语义。

## 两种取证方式

1. **契约适配器**：项目里有 `*.contract.mjs` / `behavior.*contract*` 时，按它的 adapter 接口接真实引擎跑，采运行时观测。
2. **黑盒 e2e**：没有契约就从外面驱动——起 CLI、调 HTTP、起子进程、真杀进程、读写状态目录/事件流。

**唯一不认的**：源码里搜到关键词、函数名、注释、接口声明。

## 五条硬闸

缺一条，这东西就退化成"跑个脚本看颜色"。

1. **新鲜度**：`--run` 是闸门自己 spawn 的进程，活着才算数（执行器若报 `runId` 必须对得上注入的 `ARCH_RUN_ID`）；`--input` 只给 `--max-age` 窗口（默认 300 秒）。旧结果永远不签 PASS，`--allow-stale` 只放行看明细。
2. **必跑面**：`--expected` 或冻结基线声明本轮必须有证据的 ID，缺一条就是 BLOCKED，不是"这轮没跑就算了"。
3. **证据**：`--require-evidence` 下判 PASS 必须带 `evidence`，没证据的绿等于没验。
4. **压力档**：只有显式 `--stress` 或重复跑抖动才归 STRESS_FAIL；没跑就在报告里写"未测"，别把一次绿说成稳。
5. **契约冻结**：`--freeze` 把 ID、标题、契约摘要冻进基线；ID 少了判 BLOCKED，摘要变了判 CONTRACT_FAIL，`--accept-contract-change` 才是显式批准并写回基线。

## 12 条行为维度

图内派生边界、真 fan-out / fan-in、失败分支隔离、循环退出、跨进程恢复、重复投递与副作用、HITL 暂停/恢复/拒绝、轮数终止、停滞终止、重置终止、任务观测、性能与稳定性。每条都是"跑起来能看见"的行为，不是"代码里有"的声明。

## 怎么跑

```powershell
node "<本技能目录>\scripts\gate.mjs" --project "<项目目录>" --run "<执行器命令>" --require-evidence --stress --repeat 3
```

| 场景 | 命令 |
|---|---|
| 先看有没有资格 | `--run "<cmd>" --require-evidence` |
| 出首次发布基线 | `--run "<cmd>" --require-evidence --freeze` |
| 发布前完整闸 | `--run "<cmd>" --require-evidence --stress --repeat 5 --require-baseline` |
| 回归只跑几条 | `--expected "B01,B02,P01" --run "<cmd>"` |
| 直接跑契约 | `--contract <file> [--adapter <adapter>]` |
| 回溯分析旧结果 | `--input <result.json> --allow-stale`（只出明细，永不 PASS） |

产物：`<project>/behavior-gate-report.md`（页头带 runId、门启动时间、必跑面来源、契约摘要、复跑命令），基线 `<project>/behavior-gate-baseline.json`，机读结果加 `--json <file>`。

## 判级与退出码

| 码 | 判级 | 含义 |
|---|---|---|
| 0 | PASS | 本次新鲜证据齐全、必跑面无缺、契约未变（压力档另看报告） |
| 1 | CONTRACT_FAIL | 有证据但行为不符；或契约摘要没批准就变了 |
| 2 | IDEA_BLOCKED | 拿不到证据：没跑、不新鲜、缺 case、PASS 无证据、要基线却没有 |
| 3 | 执行器错误 | 找不到执行器、起不来、吐不出 JSON —— **不是应用不合格** |
| 4 | STRESS_FAIL | 基础过了但抖动，或显式压力档下 FAIL |

优先级：3 立刻退出；2 压过一切（没证据就别谈行为）。

## 执行器输出契约

```json
{
  "startedAt": "2027-01-01T12:00:00.000Z",
  "cases": [
    {
      "id": "B02",
      "title": "join 等齐且按 node 对位",
      "status": "PASS | FAIL | BLOCKED",
      "reason": "挂的时候写第一个不满足项的原话",
      "evidence": ["stdout 事件流 join 事件的 inputs"],
      "expected": { "a": "A", "b": "B" },
      "observed": { "a": "B", "b": "A" },
      "sideEffects": { "joinCalls": 1 },
      "durationMs": 1830
    }
  ]
}
```

`status` 只认 PASS / FAIL / BLOCKED。BLOCKED = 拿不到证据，不是通过。

## 修到绿

1. 按报告逐条改**根因**，不是改断言。
2. 照页头那条复跑命令重跑，循环到绿。
3. 同一 case 连续 3 轮同样 reason：停手，带矛盾点问人。
4. 全绿后压稳定性：`--stress --repeat 5 --require-evidence`。压不住仍是 STRESS_FAIL，别自己降参数。
5. 新写的断言先故意喂一个错结果，确认它真会红——从没红过的断言等于没有。

## 边界

- 不改断言来讨好实现；确属断言写错要指出并说明。
- 负载参数可调，行为标准不可降。
- 超时分开记：执行器自己的超时 ≠ 引擎停滞。
- 每条 case 隔离：临时数据目录 / 独立端口 / 用完清理。
- 清理只关能核验为本次拥有的资源，不按进程名批杀。
- 证据写进会被复核的位置，别放进随手清理的临时目录。

## References

- `examples/`：能跑的最小三件套——`behavior.contract.mjs`（契约）、`adapter.mjs`（接引擎）、`e2e-acceptance.mjs`（黑盒）。`demo-engine.mjs` 带 `--fake=sequential|misjoin|drop` 开关，用来验证断言真的会红。
- `references/e2e-playbook.md`：黑盒执行器骨架、Windows 下管道/PTY 选型探针、行式与重绘式断言、三层超时、真杀与进程归属。
- `references/contract-cases.md`：12 条行为的判定要点、常见假实现与修法、ID 稳定性与断言指纹。
