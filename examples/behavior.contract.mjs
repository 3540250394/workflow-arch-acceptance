// 契约样例：三条行为维度，全部靠运行时观测判断，不读引擎内部变量。
// 跑法：node scripts/gate.mjs --project . --contract examples/behavior.contract.mjs
// 想让它红一次（证明断言真会红）：先设环境变量 DEMO_FAKE=sequential 或 misjoin 再跑
import { runEngine, peakConcurrent, joinInputs, completionOrder } from './adapter.mjs'

const startedAt = new Date().toISOString()
const cases = []
const add = (id, title, status, reason, extra = {}) => cases.push({ id, title, status, reason, ...extra })

const fakeArgs = process.env.DEMO_FAKE ? [`--fake=${process.env.DEMO_FAKE}`] : []
const { events } = await runEngine({ args: fakeArgs })

// B01 真并行：两个分支必须同时活着
const peak = peakConcurrent(events)
add(
  'B01', '真并行：两分支有重叠',
  peak === 2 ? 'PASS' : 'FAIL',
  peak === 2 ? '' : `峰值并发 ${peak}：两个分支没有同时活着，是排队跑的`,
  { expected: { peakConcurrent: 2 }, observed: { peakConcurrent: peak }, evidence: ['stdout 事件流 branch_start / branch_end 的重叠区间'] },
)

// B02 join 等齐且按 node 对位
const got = joinInputs(events)
const want = { a: 'A', b: 'B' }
const joins = events.filter(e => e.event === 'join').length
const aligned = JSON.stringify(got) === JSON.stringify(want)
add(
  'B02', 'join 等齐且按 node 对位',
  aligned && joins === 1 ? 'PASS' : 'FAIL',
  aligned && joins === 1 ? '' : `join 收到 ${JSON.stringify(got)}（调了 ${joins} 次），期望 ${JSON.stringify(want)}`,
  { expected: want, observed: got, sideEffects: { joinCalls: joins }, evidence: ['stdout 事件流 join 事件的 inputs'] },
)

// B03 逆序完成不串台：先证明逆序真的发生了，再判值对不对
const order = completionOrder(events)
const reversed = order[0] === 'b'
add(
  'B03', '逆序完成仍逐条对位',
  reversed ? (aligned ? 'PASS' : 'FAIL') : 'BLOCKED',
  reversed ? (aligned ? '' : '完成顺序是逆序，但 join 出来的值错位了') : '没能制造逆序完成（b 先结束的前提没出现），这条不算通过',
  { expected: { completionOrder: ['b', 'a'] }, observed: { completionOrder: order }, evidence: ['stdout 事件流 branch_end 的先后顺序'] },
)

console.log(JSON.stringify({ startedAt, cases }))
