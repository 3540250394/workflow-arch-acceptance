# agent-behavior-acceptance

**Agent 运行时 / 工作流引擎的行为验收发布闸。**
它不看你的代码，只看它跑起来有没有那个行为。你嘴上说的和你跑出来的，必须是同一件事。

> 以前叫 `workflow-arch-acceptance`。`arch` 这个词把不少人带偏了——听着像架构评审、源码静态检查。它其实一行源码结构都不看，只认运行时行为。所以改名叫 behavior + acceptance，闸门（gate）这层意思留在脚本和判级里。

## 加菲老爷先说两句

我不看你的代码。我不关心你有没有那个函数、那段注释、那个叫 `fanOut` 的变量。乔恩能在注释里写一整晚"已实现真并行"，我只回一句：两个分支同时活着吗？拿证据来。

拿不出来？那不叫通过，那叫 `IDEA_BLOCKED`——**我没看见**。欧迪没偷吃千层面，也只是因为没人看见它在厨房，不代表它没吃。喵。

所以这玩意儿不是单元测试。单元测试把时间、磁盘、子进程、并发统统 mock 掉，而行为承诺恰好全活在被 mock 掉的那部分：`kill -9` 之后还能不能接着跑、两个分支是真并行还是排队、人点了"拒绝"是不是真一个字都没干。这些你不真起进程、不真杀、不真等，就是看不见。

## 他带的家伙什

**1. 闸门 —— `scripts/gate.mjs`**
收证据、判级、开枪。唯一会挡你发布的东西。它认三种取证：项目里的 `*.contract.mjs` 契约、接真实引擎的适配器、或者纯黑盒 e2e。它唯一不认的是"源码里搜到关键词"。

**2. 五条硬闸**

- **新鲜度**：证据不放冰箱会坏。`--run` 是闸门自己拉起来的进程，活着才算数；`--input` 只给 300 秒窗口。昨天的绿灯顶不了今天，`--allow-stale` 只让你看明细，不签通过。
- **必跑面**：本轮该交哪几条证据，用 `--expected` 或基线说清楚。少一条就是 BLOCKED，不是"这轮没跑就算了"。
- **证据**：`--require-evidence` 下判 PASS 必须交出 `evidence`。顺手绿了但不留痕，等于没验。
- **压力档**：只有显式 `--stress`，或重复跑抖动，才算 `STRESS_FAIL`。没跑就写"未测"，别把一次绿说成稳。
- **契约冻结**：`--freeze` 把 case ID、标题、契约摘要冻进基线。ID 少了判 BLOCKED，摘要偷偷变了判 CONTRACT_FAIL。要改得 `--accept-contract-change` 单独批一次，批完写回基线。

**3. 12 条行为维度**
图内派生边界、真 fan-out / fan-in、失败分支隔离、循环退出、跨进程恢复、重复投递与副作用、HITL 暂停/恢复/拒绝、轮数终止、停滞终止、重置终止、任务观测、性能与稳定性。每条都是"跑起来能看见"的行为。

**4. e2e playbook —— `references/e2e-playbook.md`**
没有契约时怎么写黑盒执行器：观测点清单、Windows 下先管道还是上 ConPTY 的选型探针、行式输出和重绘式 TUI 分别怎么断言、三层超时（静默 / 心跳 / 总超时）别混成一句"卡死"、崩溃用 `taskkill /T /F` 真杀、进程归属别按名字批杀。

**5. 契约详解 —— `references/contract-cases.md`**
12 条逐条写：考什么、怎么判、常见假实现长什么样、往哪儿修。外加 ID 稳定性、断言指纹、先证明断言会红的规矩。

**6. 能跑的例子 —— `examples/`**
不是贴墙上的模板，是三个真能跑的最小件：`behavior.contract.mjs`（契约）、`adapter.mjs`（接引擎）、`e2e-acceptance.mjs`（黑盒），配一个 `demo-engine.mjs` 玩具引擎。它还带坏开关，专门用来证明断言真会红。

## 怎么使唤它

```bash
# 先看有没有资格（证据齐全才算）
node scripts/gate.mjs --project ./engine --run "node e2e-acceptance.mjs" --require-evidence

# 出首次发布基线
node scripts/gate.mjs --project ./engine --run "node e2e-acceptance.mjs" --require-evidence --freeze

# 发布前完整闸：基线 + 证据 + 压力档
node scripts/gate.mjs --project ./engine --run "node e2e-acceptance.mjs" --require-evidence --stress --repeat 5 --require-baseline

# 回归只跑几条
node scripts/gate.mjs --project ./engine --expected "B01,B02,P01" --run "node e2e-acceptance.mjs"

# 直接跑项目里的契约
node scripts/gate.mjs --project ./engine --contract ./behavior.contract.mjs --adapter ./adapter.mjs
```

跑完产出 `behavior-gate-report.md`：页头带 runId、门启动时间、必跑面来源、契约摘要和一条复跑命令；每条挂掉的 case 给出原话、期望 vs 实观、证据位置、这条在考什么、往哪儿修。

### 先看例子怎么绿、怎么红

```bash
npm run demo:e2e        # 黑盒样例：全绿
npm run demo:contract   # 契约样例：全绿
npm run demo:red        # 故意让玩具引擎串行跑 fan-out → 红
```

想验"串台能抓到"，就让玩具引擎按完成顺序错位填值：

```powershell
# Windows PowerShell
$env:DEMO_FAKE='misjoin'; npm run demo:contract
# macOS / Linux
DEMO_FAKE=misjoin npm run demo:contract
```

`misjoin` 会把 `{a:'B', b:'A'}` 交上来，`B02` / `B03` 立刻红。`sequential` 还会让 `B03` 变成 BLOCKED——因为没能制造出"逆序完成"这个前提，它不假装自己验过了。

## 判级（它什么时候咬人）

| 退出码 | 判级 | 什么意思 |
|---|---|---|
| 0 | `PASS` | 本次新鲜证据齐全、必跑面无缺、契约没变（压力档另看报告） |
| 1 | `CONTRACT_FAIL` | 有证据但行为不符；或契约摘要没批准就变了 |
| 2 | `IDEA_BLOCKED` | 拿不到证据：没跑、不新鲜、缺 case、PASS 没证据、要基线却没有 |
| 3 | 执行器错误 | 找不到执行器、起不来、吐不出 JSON —— **不是应用不合格** |
| 4 | `STRESS_FAIL` | 基础过了但抖动，或压力档下 FAIL |

优先级：3 立刻退出；2 压过一切，没证据就别谈行为。

## 执行器要吐什么

```json
{
  "startedAt": "2027-01-01T12:00:00.000Z",
  "cases": [
    {
      "id": "B02",
      "title": "join 等齐且按 node 对位",
      "status": "PASS",
      "reason": "",
      "evidence": ["stdout 事件流 join 事件的 inputs"],
      "expected": { "a": "A", "b": "B" },
      "observed": { "a": "A", "b": "B" },
      "durationMs": 1830
    }
  ]
}
```

`status` 只认 `PASS` / `FAIL` / `BLOCKED`。BLOCKED 拿不到证据，不是通过。

## 目录

```text
agent-behavior-acceptance/
├─ SKILL.md                     # 技能入口：何时触发、怎么调用、判级含义
├─ scripts/
│  └─ gate.mjs                  # 唯一闸门：收证据、判级、冻结基线
├─ references/
│  ├─ e2e-playbook.md           # 黑盒执行器写法（Windows/ConPTY/三层超时/真杀进程）
│  └─ contract-cases.md         # 12 条行为维度：考什么、怎么判、假实现特征
├─ examples/
│  ├─ behavior.contract.mjs     # 最小契约样例
│  ├─ adapter.mjs               # 接真实引擎的适配器
│  ├─ e2e-acceptance.mjs        # 黑盒样例
│  └─ demo-engine.mjs           # 玩具引擎（带能红的坏开关）
└─ package.json                 # 只声明 node>=18 与演示脚本，零第三方依赖
```

## 装进 Agent

整个文件夹丢进你的 skills 目录（比如 `workspace/.user_skills/`）。只依赖 Node 18+。

## 它不管的事

代码风格、单元测试覆盖率、变量命名、目录分层、你的人生规划。它只问一句：跑起来有没有那个行为。喵。

## License

MIT
