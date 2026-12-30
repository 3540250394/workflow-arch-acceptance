#!/usr/bin/env node
// 通用工作流架构验收 gate
// 用法:
//   node arch_gate.mjs --project <dir> [--run "<cmd>"] [--contract <file>] [--adapter <file>]
//                      [--input <result.json>] [--repeat N] [--out <report.md>]
// 退出码: 0 PASS | 1 CONTRACT_FAIL | 2 IDEA_BLOCKED | 4 STRESS_FAIL | 3 找不到执行器/解析失败
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const argv = process.argv.slice(2)
const opt = (name, def) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def
}

const project = resolve(opt('project', process.cwd()))
const runCmd = opt('run', null)
const adapterArg = opt('adapter', null)
const inputArg = opt('input', null)
const repeat = Math.max(1, parseInt(opt('repeat', '1'), 10) || 1)
const outFile = resolve(opt('out', join(project, 'arch-acceptance-report.md')))

// ---------- 找执行器 ----------
let contractFile = opt('contract', null) ? resolve(opt('contract')) : null
if (!contractFile && !runCmd && !inputArg) {
  const cands = []
  const scan = (dir, depth) => {
    if (depth < 0) return
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue
      const p = join(dir, e.name)
      if (e.isDirectory()) scan(p, depth - 1)
      else if (/\.contract\.(mjs|cjs|js)$/i.test(e.name) || /architecture.*contract/i.test(e.name)) cands.push(p)
    }
  }
  try { scan(project, 2) } catch {}
  if (cands.length) contractFile = cands[0]
}

if (!runCmd && !inputArg && !contractFile) {
  console.error(`找不到验收执行器：项目 ${project} 里没有 *.contract.* 文件。`)
  console.error('请用 --run "<e2e 命令>" 或 --input <结果.json>；没有执行器就先按 references/e2e-playbook.md 写一个。')
  process.exit(3)
}
if (adapterArg && !existsSync(resolve(adapterArg))) { console.error(`找不到适配器: ${adapterArg}`); process.exit(3) }
if (contractFile && !existsSync(contractFile)) { console.error(`找不到契约文件: ${contractFile}`); process.exit(3) }

// ---------- 跑一次，拿原始 JSON ----------
function runOnce() {
  if (inputArg) {
    if (repeat > 1 && inputArg) return parseJson(readFileSync(resolve(inputArg), 'utf8'))
    return parseJson(readFileSync(resolve(inputArg), 'utf8'))
  }
  let r
  if (runCmd) {
    r = spawnSync(runCmd, { cwd: project, shell: true, encoding: 'utf8', timeout: 600000, maxBuffer: 64 * 1024 * 1024 })
  } else {
    const a = [contractFile]
    if (adapterArg) a.push(resolve(adapterArg))
    r = spawnSync(process.execPath, a, { cwd: project, encoding: 'utf8', timeout: 600000, maxBuffer: 64 * 1024 * 1024 })
  }
  if (r.error) throw r.error
  const out = (r.stdout || '').trim()
  const j = parseJsonOrNull(out)
  if (!j) throw new Error(`执行器没吐有效 JSON（exit ${r.status}）: ${(r.stderr || out).slice(0, 500)}`)
  return j
}
function parseJsonOrNull(s) {
  const i = s.indexOf('{'), j = s.lastIndexOf('}')
  if (i < 0 || j <= i) return null
  try { return JSON.parse(s.slice(i, j + 1)) } catch { return null }
}
function parseJson(s) {
  const j = parseJsonOrNull(s)
  if (!j) throw new Error('结果文件不是有效 JSON')
  return j
}

// ---------- 归一化 ----------
function normStatus(s) {
  const v = String(s || '').toLowerCase()
  if (/(^|\b)(pass|passed|ok|success|green)(\b|$)/.test(v)) return 'PASS'
  if (/(block|skip|pending|todo|missing|not.?run|pending)/.test(v)) return 'BLOCKED'
  if (/(fail|failed|error|red)/.test(v)) return 'FAIL'
  if (!v) return 'BLOCKED'
  return 'FAIL'
}
function normalize(json) {
  const arr = json.rows || json.cases || json.tests || json.results || (Array.isArray(json) ? json : null)
  if (!arr || !arr.length) throw new Error('执行器 JSON 里没有 rows / cases / tests 数组')
  return arr.map((x, k) => ({
    id: String(x.id ?? x.name ?? `C${k + 1}`),
    title: String(x.title ?? x.name ?? x.description ?? ''),
    status: normStatus(x.status ?? (x.pass === true ? 'PASS' : x.pass === false ? 'FAIL' : '')),
    reason: String(x.reason ?? x.message ?? x.error ?? ''),
  }))
}

const runs = []
for (let k = 0; k < repeat; k++) {
  try { runs.push({ ok: true, cases: normalize(runOnce()) }) }
  catch (e) { runs.push({ ok: false, error: e.message }) }
}
const crashed = runs.find(r => !r.ok)
if (crashed) { console.error(`执行器异常: ${crashed.error}`); process.exit(3) }

// ---------- 汇总 ----------
const ids = runs[0].cases.map(c => c.id)
const rows = ids.map(id => {
  const get = r => r.cases.find(c => c.id === id) || { status: 'BLOCKED', title: '', reason: '本次运行没产出该 case' }
  const statuses = runs.map(r => get(r).status)
  const uniq = new Set(statuses)
  let status = 'PASS'
  const flaky = uniq.size > 1 && uniq.has('PASS')
  if (flaky) status = 'FLAKY'
  else if (statuses.includes('BLOCKED')) status = 'BLOCKED'
  else if (statuses.includes('FAIL')) status = 'FAIL'
  const first = get(runs[0])
  return { id, status, flaky, title: first.title, reason: first.reason || runs.map(r => get(r).reason).find(Boolean) || '' }
})

const anyBlocked = rows.some(r => r.status === 'BLOCKED')
const anyFail = rows.some(r => r.status === 'FAIL')
const anyFlaky = rows.some(r => r.status === 'FLAKY')
let overall, exitCode
if (anyBlocked) { overall = 'IDEA_BLOCKED'; exitCode = 2 }
else if (anyFail) { overall = 'CONTRACT_FAIL'; exitCode = 1 }
else if (anyFlaky) { overall = 'STRESS_FAIL'; exitCode = 4 }
else { overall = 'PASS'; exitCode = 0 }

// ---------- 通用排障建议（按标题/原因关键词匹配） ----------
const ADVICE = [
  { re: /fan[- ]?out|fan[- ]?in|parallel|并发|并行|收拢|join|concurrent/i,
    meaning: '并行分发必须真并行（有重叠），收拢必须等全部分支完成，结果按节点对位不串台。',
    fix: 'join 改成等"全分支完成计数/收集"再触发，按 node 键收值；分支调度用真实并发（Promise.all / 多线程 / 独立进程）。' },
  { re: /recover|crash|restart|resume|kill|恢复|崩溃|重启|续跑/i,
    meaning: '进程被硬杀后重启，必须从落盘状态接着跑：不重做已提交的，不丢已经承诺的。',
    fix: '提交先落盘（含 key / 消息 id），恢复时按 key 判已提交；通知类动作走 outbox 重放；别靠内存态。' },
  { re: /idempot|duplicate|replay|重复|幂等|副作用|effect|投递|deliver/i,
    meaning: '重复投递不能产生重复副作用；副作用结果不确定时不许自动重放。',
    fix: '副作用前写 intent、拿到回执写 result；按消息 id/key 幂等；不确定状态进入待对账（needs_reconciliation）。' },
  { re: /approval|human|confirm|reject|hitl|确认|拒绝|人工|审批/i,
    meaning: '等待人工确认不能占死资源、要能持久化恢复；拒绝不是同意，不能触发动作。',
    fix: '审批做成可持久化的挂起节点并释放槽位；拒绝走独立分支短路后续调用；拒绝/过期答案不能被当作同意。' },
  { re: /round|stall|reset|limit|终止|预算|budget|上限/i,
    meaning: '轮数、停滞、重置三种终止条件各自独立计数、独立触发，触发时要留下可复盘的 terminal 事件与 reason。',
    fix: '三种预算分开计数与判定；终止时写 terminal 事件带 reason；事件 id 不重复；耗时/用量等观测值落全。' },
  { re: /loop|iteration|循环|subgraph|子图|route|路由/i,
    meaning: '路由只跑选中的分支；循环到预算必须退出并给出 reason；未选中路径不能启动。',
    fix: '路由前置判断；循环预算按 iteration 计数强制退出并写 reason。' },
  { re: /event|observ|trace|log|复盘|terminal|观测/i,
    meaning: '全生命周期事件可复盘：事件齐全、id 唯一、终止事件带原因、关键指标可读。',
    fix: '统一事件流出（不裁剪），事件 id 唯一，终止时补 terminal 事件与指标。' },
  { re: /timeout|slow|latency|性能|并发|memory|leak|泄漏/i,
    meaning: '负载下不塌、不泄漏、不抖。',
    fix: '查并发上限、清理资源、重试退避；重复跑对比结果稳定性。' },
]
const DEFAULT_ADVICE = { meaning: '看 reason 原话里断言的第一个不满足项。', fix: '按断言线索定位对应实现，改根因，别改断言。' }
const adviceFor = r => ADVICE.find(a => a.re.test(`${r.title} ${r.reason} ${r.id}`)) || DEFAULT_ADVICE

// ---------- 报告 ----------
const pad = s => String(s).padEnd(8)
const L = []
L.push('# 工作流架构验收报告', '')
L.push(`- 时间：${new Date().toISOString()}`)
L.push(`- 项目：${project}`)
L.push(`- 执行器：${inputArg ? 'input ' + resolve(inputArg) : runCmd ? runCmd : contractFile + (adapterArg ? ' + ' + resolve(adapterArg) : '')}`)
L.push(`- 重复：${repeat} 次`)
L.push(`- 总体判定：**${overall}**（退出码 ${exitCode}）`, '')
L.push('## 总览', '', '| case | 状态 | 标题 |', '|---|---|---|')
for (const r of rows) L.push(`| ${r.id} | ${r.status}${r.flaky ? '（抖动）' : ''} | ${r.title} |`)
L.push('', '## 挂了的怎么修', '')
if (overall === 'PASS') L.push('全部 PASS，无需修复。')
for (const r of rows) {
  if (r.status === 'PASS' && !r.flaky) continue
  const a = adviceFor(r)
  L.push(`### ${r.id}${r.title ? ' — ' + r.title : ''}`, '')
  L.push(`- 结果：${r.status}${r.flaky ? '（多次运行结果不稳定 = 抖动）' : ''}`)
  L.push(`- 原话：${(r.reason || '（无）').replace(/\s+/g, ' ')}`)
  L.push(`- 这条在考什么：${a.meaning}`)
  L.push(`- 修法方向：${a.fix}`, '')
}
if (overall !== 'PASS') {
  L.push('## 下一步', '')
  L.push('1. 按上面逐条修实现（不是改断言），改完重跑本脚本，循环到全 PASS。')
  L.push('2. 同一 case 连续 3 轮同样 reason：停手，带矛盾点问人。')
  L.push('3. 全 PASS 后 `--repeat 5` 查抖动，再加并发 / 长跑负载进压力层。')
}
writeFileSync(outFile, L.join('\n') + '\n', 'utf8')

console.log(`总体：${overall}（退出码 ${exitCode}）`)
for (const r of rows) console.log(`  ${pad(r.id)} ${r.status}${r.flaky ? ' 抖动' : ''}  ${r.title}`)
console.log(`报告：${outFile}`)
process.exit(exitCode)
