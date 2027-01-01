// 最小的被测引擎：两个分支真并行，join 等齐，按 node 对位收值。
// 用法：node demo-engine.mjs [--fake=sequential|misjoin|drop]
//   sequential  分支串行执行（假 fan-out）
//   misjoin     join 按完成顺序填空（串台）
//   drop        join 只收第一个完成的（没等齐）
// 事件一行一个 JSON，发到 stdout —— 这就是外面唯一能看到的东西。
const argv = process.argv.slice(2)
const fake = (argv.find(a => a.startsWith('--fake=')) || '').split('=')[1] || 'none'

const t0 = Date.now()
const emit = o => process.stdout.write(JSON.stringify({ ...o, ts: Date.now() - t0 }) + '\n')
const sleep = ms => new Promise(r => setTimeout(r, ms))

// b 故意比 a 短：制造"后启动的先完成"的逆序
const PLAN = [
  { node: 'a', ms: 260, value: 'A' },
  { node: 'b', ms: 90, value: 'B' },
]

const finished = []   // 真实完成顺序，用来制造串台

async function branch(n) {
  emit({ event: 'branch_start', node: n.node })
  await sleep(n.ms)
  emit({ event: 'branch_end', node: n.node })
  finished.push(n)
  return n
}

let results
if (fake === 'sequential') {
  results = []
  for (const n of PLAN) results.push(await branch(n))   // 排队跑，峰值并发永远 1
} else {
  results = await Promise.all(PLAN.map(branch))          // 真并行
}

let inputs
if (fake === 'drop') {
  inputs = { [results[0].node]: results[0].value }
} else if (fake === 'misjoin') {
  // 按"完成先后"取值，填进"计划顺序"的键位 = 串台
  inputs = {}
  PLAN.forEach((p, i) => { inputs[p.node] = finished[i].value })
} else {
  inputs = Object.fromEntries(results.map(r => [r.node, r.value]))
}

emit({ event: 'join', inputs })
emit({ event: 'done', reason: 'all_branches' })
