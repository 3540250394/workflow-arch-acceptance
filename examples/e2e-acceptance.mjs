// e2e 黑盒样例：不 import 适配器、不碰引擎内部，纯从外面看。
// 跑法：node scripts/gate.mjs --project . --run "node examples/e2e-acceptance.mjs" --require-evidence
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ENGINE = fileURLToPath(new URL('./demo-engine.mjs', import.meta.url))
const FAKE = (process.argv.find(a => a.startsWith('--fake=')) || '').split('=')[1] || 'none'

const cases = []

// 黑盒驱动：起进程、读 stdout、等它自己结束
function drive(args = []) {
  return new Promise((res, rej) => {
    const child = spawn(process.execPath, [ENGINE, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    const events = []
    let buf = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', s => {
      buf += s
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        if (!line) continue
        try { events.push(JSON.parse(line)) } catch { /* 忽略非事件行 */ }
      }
    })
    const timer = setTimeout(() => { child.kill(); rej(new Error('引擎没在 5s 内结束')) }, 5000)
    child.on('error', e => { clearTimeout(timer); rej(e) })
    child.on('exit', () => { clearTimeout(timer); res(events) })
  })
}

const run = async (id, title, fn) => {
  const t0 = Date.now()
  try {
    const r = await fn()
    cases.push({ id, title, status: r.reason ? 'FAIL' : 'PASS', reason: r.reason || '', evidence: r.evidence || [], expected: r.expected, observed: r.observed, durationMs: Date.now() - t0 })
  } catch (e) {
    cases.push({ id, title, status: 'FAIL', reason: e.message, durationMs: Date.now() - t0 })
  }
}

await run('E01', '从外部看得到真并行', async () => {
  const events = await drive([`--fake=${FAKE}`])
  let cur = 0
  let peak = 0
  for (const e of events) {
    if (e.event === 'branch_start') { cur += 1; peak = Math.max(peak, cur) }
    else if (e.event === 'branch_end') { cur -= 1 }
  }
  return {
    reason: peak === 2 ? '' : `峰值并发 ${peak}：两个分支没有同时活着`,
    expected: { peakConcurrent: 2 },
    observed: { peakConcurrent: peak },
    evidence: ['子进程 stdout 事件流（branch_start / branch_end 重叠）'],
  }
})

await run('E02', '逆序完成后 join 不串台', async () => {
  const events = await drive([`--fake=${FAKE}`])
  const ends = events.filter(e => e.event === 'branch_end').map(e => e.node)
  const inputs = events.find(e => e.event === 'join')?.inputs ?? null
  if (ends[0] !== 'b') return { reason: '没能制造逆序完成，前提不成立', evidence: ['branch_end 顺序'] }
  const ok = JSON.stringify(inputs) === JSON.stringify({ a: 'A', b: 'B' })
  return {
    reason: ok ? '' : `join 收到 ${JSON.stringify(inputs)}，值错位了`,
    expected: { a: 'A', b: 'B' },
    observed: inputs,
    evidence: ['子进程 stdout 事件流（branch_end 顺序 + join inputs）'],
  }
})

console.log(JSON.stringify({ startedAt: new Date().toISOString(), cases }))
process.exitCode = cases.every(c => c.status === 'PASS') ? 0 : 1
