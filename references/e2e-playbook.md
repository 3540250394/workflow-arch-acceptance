# 通用 e2e 验收执行器 playbook

没有契约、也没有现成测试时的做法：写一个黑盒 e2e 脚本，从外部驱动被测引擎，把"看到的行为"变成统一 JSON 吐给 `arch_gate.mjs`。

## 输出格式（必须）

```json
{"cases":[
  {"id":"F01","title":"真 fan-out：两分支有重叠","status":"PASS","reason":""},
  {"id":"F02","title":"fan-in 等全部分支","status":"FAIL","reason":"join 在第 1 个分支完成时就触发"},
  {"id":"F03","title":"kill -9 后恢复接着跑","status":"BLOCKED","reason":"没有可落盘的状态目录，无法取证"}
]}
```

status 只允许 `PASS` / `FAIL` / `BLOCKED`。BLOCKED = 拿不到证据（没入口、没适配器），不是通过。

## 观测点（从外面看，别读内部变量）

- 子进程：退出码、stdout/stderr、是否还活着
- 文件：状态目录、落盘文件、数据库/sqlite、outbox、锁文件
- 日志 / 事件流：事件 id、类型、顺序、terminal 事件、reason
- 网络：HTTP 请求次数 / body / header（用本地 mock server 记）
- 计时：并发是否真重叠（barrier 后计时）、耗时

## 崩溃与恢复怎么测

- 真杀：`child.kill('SIGKILL')`（Linux/macOS）或 `taskkill /PID <pid> /F`（Windows），不是 try-catch 模拟
- 重启：新起一个进程，同一个 home/状态目录，进程之间不共享内存
- 断言：恢复进程不重做已提交的、不丢已承诺的通知、副作用次数对得上

## 并发 / fan-out 怎么验

- 设一个 barrier：两个分支都"到达"之后再放行，测峰值并发（同时活着的分支数）
- 强制逆序完成（后启动的先结束），看收拢输入的 `{node, value}` 有没有串
- 别信引擎自己报的并发数，要自己数（进程数 / 请求时间重叠 / mock server 记录）

## 超时与隔离

- 每条 case 一个临时目录 / 独立端口，跑完清理
- 每条 case 单独计时与超时；执行器超时 ≠ 引擎停滞（stall）
- 一条 case 挂了继续跑下一条，别整体崩

## 骨架（Node，按需改）

```js
// e2e-acceptance.mjs —— 运行: node e2e-acceptance.mjs
import { spawn } from 'node:child_process'
const cases = []
const run = async (id, title, fn) => {
  try { const reason = await fn(); cases.push({ id, title, status: reason ? 'FAIL' : 'PASS', reason: reason || '' }) }
  catch (e) { cases.push({ id, title, status: 'FAIL', reason: e.message }) }
}
await run('F01', '真 fan-out：两分支有重叠', async () => {
  // 启动被测程序，用 mock server / barrier 测重叠；返回 '' 通过，否则返回失败原因
  return ''
})
console.log(JSON.stringify({ cases }))
process.exitCode = cases.every(c => c.status === 'PASS') ? 0 : 1
```

跑 gate：`node arch_gate.mjs --project <项目> --run "node e2e-acceptance.mjs" --repeat 3`

## 写执行器的硬规矩

- 不 import 内部实现去读私有变量当证据（可以 import 公开入口驱动）
- 不改被测代码来让 case 过；修的是被测引擎的根因
- 拿不到证据就 BLOCKED，并写清为什么拿不到
