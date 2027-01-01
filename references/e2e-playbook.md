# 通用 e2e 验收执行器 playbook

没有契约、也没有现成测试时的做法：写一个黑盒 e2e 脚本，从外部驱动被测引擎，把"看到的行为"变成统一 JSON 吐给 `scripts/gate.mjs`。

## 输出格式（必须）

```json
{
  "startedAt": "2027-01-01T12:00:00.000Z",
  "cases": [
    {"id":"F01","title":"真 fan-out：两分支有重叠","status":"PASS","reason":"","evidence":["evidence/F01-peak.txt"],"expected":{"peakConcurrent":2},"observed":{"peakConcurrent":2},"durationMs":1830},
    {"id":"F02","title":"fan-in 等全部分支","status":"FAIL","reason":"join 在第 1 个分支完成时就触发","evidence":["evidence/F02-events.json"]},
    {"id":"F03","title":"kill -9 后恢复接着跑","status":"BLOCKED","reason":"没有可落盘的状态目录，无法取证"}
  ]
}
```

`status` 只允许 `PASS` / `FAIL` / `BLOCKED`。BLOCKED = 拿不到证据（没入口、没适配器），不是通过。
`evidence` 是 gate 判"有没有证据"的依据，`--require-evidence` 下空数组直接判 BLOCKED。
`expected` / `observed` 在 FAIL 时尤其值钱：报告里会把两边摊开，修的人不用猜差在哪。

## 观测点（从外面看，别读内部变量）

- 子进程：退出码、stdout/stderr、是否还活着、什么时候死的
- 文件：状态目录、落盘文件、数据库/sqlite、outbox、锁文件
- 日志 / 事件流：事件 id、类型、顺序、terminal 事件、reason
- 网络：HTTP 请求次数 / body / header（用本地 mock server 记）
- 计时：并发是否真重叠（barrier 后计时）、耗时分布

结果优先查外部观测。例如要验"到底发给哪个通道"，就走应用真实配置接本地测试端点，在两个通道的接收记录里对账，而不是读应用自己报的字段。

## Windows 下先选驱动：管道还是 PTY

Node 默认 `spawn` + 重定向管道就够；只有需要 raw mode、逐键事件、光标重绘时才上 `node-pty` 接 ConPTY。别拿 PowerShell 去模拟终端。

下面这个探针测的是"等到真实就绪标记后，发一条真实命令，能读到这次动作特有的新结果"——不是"又多吐了几个字节"。把两个正则换成应用实际的提示符和结果标记：

```js
// probe.mjs —— node probe.mjs node <真实入口> <隔离数据目录参数...>
// 环境变量：READY_RE、RESULT_RE
import { spawn } from 'node:child_process'
import { stripVTControlCharacters as strip } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'

const [cmd, ...args] = process.argv.slice(2)
const { READY_RE, RESULT_RE } = process.env
if (!cmd || !READY_RE || !RESULT_RE) throw Error('需要命令、READY_RE、RESULT_RE')
const p = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] })
let out = '', err = '', fault
p.stdout.setEncoding('utf8').on('data', s => out += s)
p.stderr.setEncoding('utf8').on('data', s => err += s)
p.on('error', e => { fault = e })
p.stdin.on('error', e => { fault = e })

async function wait(re, from = 0, ms = 5000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (re.test(strip(out.slice(from)))) return
    if (fault || p.exitCode !== null || p.signalCode) break
    await sleep(50)
  }
  throw Error(`${re}: ${fault?.message ?? p.exitCode ?? 'deadline'}; ${strip(err).slice(-200)}`)
}

try {
  await wait(new RegExp(READY_RE, 'm'))
  const from = out.length
  p.stdin.write('/help\n')
  await wait(new RegExp(RESULT_RE, 'm'), from)
  console.log('PIPE_OK')
} finally {
  p.kill()
}
```

`PIPE_OK` = 这条路径用管道能驱动。应用明确报缺 TTY，或者同一路径管道驱动不了、换 PTY 就行，才升级到 `node-pty`。两边都超时，先查入口、配置和就绪标记，别凭超时选技术栈。

探测成功后，正式 harness 启动时要建立可核验的**进程归属**：优先用 Windows Job Object 封住本次进程树，退出时整组关掉。**不要按 `node.exe` 之类的名字批杀**，那会杀掉别人的实例。

## 三种断言写法

- **行式输出**：保留原始流，去 ANSI 后用锚定提示符或"标签＋区块"匹配；只匹配动作之后产生的那段（记下偏移量），不按固定行号。
- **重绘式 TUI**：ConPTY 只负责输入输出，不提供屏幕快照。要断言画面就上终端解析器还原可见屏幕，固定行列尺寸后匹配语义区块——把滚动历史去 ANSI 当成"最后一帧"是错的。
- **外部对账**：能查外部记录就别看屏幕。请求到达哪个端点、副作用发生几次、文件写了几遍，都比"界面显示了什么"硬。

## 崩溃与恢复怎么测

- 真杀：`child.kill('SIGKILL')`（POSIX）或 `taskkill /PID <pid> /T /F`（Windows），不是 try-catch 模拟。
- 重启：新起一个进程，同一个 home / 状态目录，进程之间不共享内存。
- 断言：恢复进程不重做已提交的、不丢已承诺的通知、副作用次数对得上。
- 证据：杀之前的进程 id 与状态文件快照、杀之后同一目录的内容、恢复进程的事件流。

## 并发 / fan-out 怎么验

- 设 barrier：两个分支都"到达"之后再放行，测峰值并发（同时活着的分支数）。
- 强制逆序完成（后启动的先结束），看收拢的 `{node, value}` 有没有串位。
- 别信引擎自己报的并发数，自己数：进程数、请求时间重叠、mock server 的到达记录。

## 三层超时，别混成一句"卡死"

| 层 | 是什么 | 记法 |
|---|---|---|
| 静默超时 | 一段时间没有任何输出/进度 | 超过阈值记 `silent`，附最后一行原话 |
| 心跳超时 | 应用承诺的进度事件没来 | 有进度契约时才算卡死，否则只记 `no-heartbeat` |
| 总超时 | harness 自己的兜底 | 记 `harness-timeout`，不等于应用停滞 |

三层分开记进 `reason`，否则修的人会去改性能而真正的问题是入口配错。

## 隔离与证据落盘

- 每条 case 一个临时数据目录 / 独立端口，跑完清理。
- 每条 case 单独计时与超时；一条挂了继续跑下一条，别整体崩。
- 证据写到**清理范围之外**（如 `<project>/.verify/runs/<runId>/evidence/`），清理后还要能重新打开核对。
- 清理只关本次拥有的进程/容器，不碰别的实例；清完确认证据还在。

## 骨架（Node，按需改）

```js
// e2e-acceptance.mjs —— node e2e-acceptance.mjs
import { spawn } from 'node:child_process'

const runId = process.env.ARCH_RUN_ID || null
const cases = []
const run = async (id, title, fn) => {
  const t0 = Date.now()
  try {
    const r = await fn()            // 返回 { reason, evidence, expected, observed, sideEffects }
    cases.push({ id, title, status: r?.reason ? 'FAIL' : 'PASS', reason: r?.reason || '', evidence: r?.evidence || [], expected: r?.expected, observed: r?.observed, sideEffects: r?.sideEffects, durationMs: Date.now() - t0 })
  } catch (e) {
    cases.push({ id, title, status: 'FAIL', reason: e.message, durationMs: Date.now() - t0 })
  }
}

await run('F01', '真 fan-out：两分支有重叠', async () => {
  // 起被测程序，用 mock server / barrier 测重叠；返回 { reason:'' , evidence:[...] } 即通过
  return { reason: '' }
})

console.log(JSON.stringify({ runId, startedAt: new Date().toISOString(), cases }))
process.exitCode = cases.every(c => c.status === 'PASS') ? 0 : 1
```

跑 gate：`node scripts/gate.mjs --project <项目> --run "node e2e-acceptance.mjs" --require-evidence --repeat 3`

## 写执行器的硬规矩

- 不 import 内部实现去读私有变量当证据（可以 import 公开入口驱动）。
- 不改被测代码来让 case 过；修的是被测引擎的根因。
- 拿不到证据就 BLOCKED，并写清为什么拿不到。
- 不像素级抠界面：能查外部观测就查外部观测。
