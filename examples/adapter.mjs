// 适配器：把被测引擎拉起来，收集它吐的事件。
// 契约文件 import 这个，拿到 events 再自己做断言。
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ENGINE = fileURLToPath(new URL('./demo-engine.mjs', import.meta.url))

export async function runEngine({ args = [], timeoutMs = 5000 } = {}) {
  const child = spawn(process.execPath, [ENGINE, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
  const events = []
  let buf = ''
  let stderr = ''

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', s => {
    buf += s
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim()
      buf = buf.slice(i + 1)
      if (!line) continue
      try { events.push(JSON.parse(line)) } catch { /* 非事件行忽略 */ }
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', s => { stderr += s })

  await new Promise((res, rej) => {
    const timer = setTimeout(() => { child.kill(); rej(new Error('引擎超时，没在预算内结束')) }, timeoutMs)
    child.on('error', e => { clearTimeout(timer); rej(e) })
    child.on('exit', code => { clearTimeout(timer); res(code) })
  })
  return { events, stderr, engine: process.execPath }
}

// 峰值并发：靠事件顺序数"同时活着的分支数"，不信引擎自己报的数
export function peakConcurrent(events) {
  let cur = 0
  let peak = 0
  for (const e of events) {
    if (e.event === 'branch_start') { cur += 1; peak = Math.max(peak, cur) }
    else if (e.event === 'branch_end') { cur -= 1 }
  }
  return peak
}

export function joinInputs(events) {
  return events.find(e => e.event === 'join')?.inputs ?? null
}

export function completionOrder(events) {
  return events.filter(e => e.event === 'branch_end').map(e => e.node)
}
