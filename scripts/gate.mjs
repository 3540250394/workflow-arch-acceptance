#!/usr/bin/env node
// agent-behavior-acceptance · 行为验收发布闸（gate v2）
// 用法:
//   node gate.mjs --project <dir> [--run "<cmd>" | --contract <file> [--adapter <file>] | --input <result.json>]
//                      [--expected <ids.json|"G01,G02">] [--freeze] [--stress] [--repeat N]
//                      [--require-evidence] [--require-baseline] [--allow-stale]
//                      [--accept-contract-change] [--out <report.md>] [--json <result.json>]
// 退出码: 0 PASS | 1 CONTRACT_FAIL | 2 IDEA_BLOCKED | 4 STRESS_FAIL | 3 执行器错误
//
// v2 相对 v1 改掉的东西（每条都是真缺陷，不是风格问题）：
//   1. 新鲜度：结果必须绑定本次 gate 启动（startedAt/runId）；--input 读旧文件不再算证据。
//   2. 必跑面：ID 取 --expected / 基线 / 各轮并集，缺一条判 BLOCKED，不再只看首轮。
//   3. 证据：normalize 保留 evidence/observed/expected/sideEffects/durationMs，报告里逐条列。
//   4. 压力档：只有显式 --stress 或重复运行出现抖动才归 STRESS_FAIL；没跑就写"未测"。
//   5. 假重跑：--input 配 --repeat>1 或 --stress 直接报执行器错误，不假装跑过。
//   6. 契约冻结：基线记 ID/标题/契约文件摘要，变了必须 --accept-contract-change 才放行。
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

const BOOL = new Set([
  'freeze', 'stress', 'require-evidence', 'require-baseline',
  'allow-stale', 'accept-contract-change', 'help',
])

function parseArgv(argv) {
  const flags = new Set()
  const vals = new Map()
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    const k = a.slice(2)
    if (BOOL.has(k)) { flags.add(k); continue }
    const v = argv[i + 1]
    if (v === undefined || v.startsWith('--')) vals.set(k, true)
    else { vals.set(k, v); i++ }
  }
  return { flags, vals }
}

const { flags, vals } = parseArgv(process.argv.slice(2))
const val = (k, d = null) => (vals.has(k) && vals.get(k) !== true ? String(vals.get(k)) : d)

if (flags.has('help')) {
  console.log(`behavior gate v2 · Agent 行为验收发布闸

取证方式（三选一，优先运行时）：
  --run "<cmd>"                     跑一个 e2e 执行器，读它 stdout 的 JSON
  --contract <file> [--adapter <f>] 跑项目里的 *.contract.mjs
  --input <result.json>             读现成结果（必须带 startedAt/runId，否则判不新鲜）

判级控制：
  --expected <file|"G01,G02">   本轮必跑 ID；缺一条即 IDEA_BLOCKED
  --freeze                       当前全绿时，把 ID/标题/契约摘要冻成基线
  --stress                       启用压力档（执行器收到 ARCH_STRESS=1）
  --repeat N                     重复跑 N 轮，结果不一致即 STRESS_FAIL
  --require-evidence             每条 PASS 必须交 evidence，没有就判 BLOCKED
  --require-baseline             没有冻结基线就不签发布（判 IDEA_BLOCKED）
  --allow-stale                  仅诊断用：允许读任意年龄的旧结果，但永不判 PASS
  --max-age <秒>                  --input 的新鲜窗口，默认 300 秒
  --accept-contract-change       契约摘要变了，明确批准并更新基线

输出：
  --out <report.md>              默认 <project>/behavior-gate-report.md
  --json <result.json>           机读结果，可喂给别的技能（形状见 SKILL.md）

退出码：0 PASS | 1 CONTRACT_FAIL | 2 IDEA_BLOCKED | 4 STRESS_FAIL | 3 执行器错误`)
  process.exit(0)
}

const gateStart = Date.now()
const gateStartedAt = new Date(gateStart).toISOString()
const runId = `run-${gateStartedAt.replace(/[-:.TZ]/g, '').slice(0, 14)}-${randomUUID().slice(0, 8)}`
const project = resolve(val('project', process.cwd()))
const runCmd = val('run')
const adapterArg = val('adapter')
const inputArg = val('input')
const repeat = Math.max(1, parseInt(val('repeat', '1'), 10) || 1)
const stressMode = flags.has('stress')
const requireEvidence = flags.has('require-evidence')
const requireBaseline = flags.has('require-baseline')
const allowStale = flags.has('allow-stale')
const maxAge = Math.max(1, parseInt(val('max-age', '300'), 10) || 300)
const acceptContractChange = flags.has('accept-contract-change')
const outFile = resolve(val('out', join(project, 'behavior-gate-report.md')))
const jsonFile = val('json') ? resolve(val('json')) : null
const baselinePath = join(project, 'behavior-gate-baseline.json')

const die = (msg, code = 3) => { console.error(msg); process.exit(code) }

// ---------- 找执行器 ----------
let contractFile = val('contract') ? resolve(val('contract')) : null
if (!contractFile && !runCmd && !inputArg) {
  const cands = []
  const scan = (dir, depth) => {
    if (depth < 0) return
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name.startsWith('.') || e.name === 'dist' || e.name === 'build') continue
      const p = join(dir, e.name)
      if (e.isDirectory()) scan(p, depth - 1)
      else if (/\.contract\.(mjs|cjs|js)$/i.test(e.name) || /(architecture|behavior).*contract/i.test(e.name)) cands.push(p)
    }
  }
  scan(project, 2)
  if (cands.length) contractFile = cands[0]
}

if (!runCmd && !inputArg && !contractFile) {
  console.error(`找不到验收执行器：项目 ${project} 里没有 *.contract.* 文件。`)
  console.error('请用 --run "<e2e 命令>" 或 --input <结果.json>；没有执行器就先按 references/e2e-playbook.md 写一个。')
  process.exit(3)
}
if (adapterArg && !existsSync(resolve(adapterArg))) die(`找不到适配器: ${adapterArg}`)
if (contractFile && !existsSync(contractFile)) die(`找不到契约文件: ${contractFile}`)

// 假重跑拦死：读同一份文件重复 N 次不会产生任何新观测
if (inputArg && repeat > 1) die('--input 不能和 --repeat>1 同用：读同一个文件重复 N 次不是重跑，请用 --run 重跑执行器。')
if (inputArg && stressMode) die('--input 不能开 --stress：旧结果无法承载本次负载，请用 --run 真跑。')

// ---------- JSON ----------
function parseJsonOrNull(s) {
  const i = String(s).indexOf('{'), j = String(s).lastIndexOf('}')
  if (i < 0 || j <= i) return null
  try { return JSON.parse(String(s).slice(i, j + 1)) } catch { return null }
}
function parseJsonFile(p) {
  const j = parseJsonOrNull(readFileSync(p, 'utf8'))
  if (!j) throw new Error(`结果文件不是有效 JSON: ${p}`)
  return j
}

// ---------- 归一化（保留证据字段） ----------
function normStatus(s) {
  const v = String(s || '').toLowerCase()
  if (/(^|\b)(pass|passed|ok|success|green)(\b|$)/.test(v)) return 'PASS'
  if (/(block|skip|pending|todo|missing|not.?run|unsupported)/.test(v)) return 'BLOCKED'
  if (/(fail|failed|error|red)/.test(v)) return 'FAIL'
  if (!v) return 'BLOCKED'
  return 'FAIL'
}
function asList(v) {
  if (v == null) return []
  const arr = Array.isArray(v) ? v : [v]
  return arr.map(x => (typeof x === 'string' ? x : JSON.stringify(x))).filter(x => x && x !== '""')
}
function normalize(json) {
  const arr = json.rows || json.cases || json.tests || json.results || (Array.isArray(json) ? json : null)
  if (!arr || !arr.length) throw new Error('执行器 JSON 里没有 rows / cases / tests 数组')
  const meta = {
    runId: json.runId ?? json.meta?.runId ?? null,
    startedAt: json.startedAt ?? json.meta?.startedAt ?? json.startedTs ?? null,
    appVersion: json.appVersion ?? json.version ?? json.meta?.appVersion ?? null,
    contractDigest: json.contractDigest ?? null,
  }
  const cases = arr.map((x, k) => ({
    id: String(x.id ?? x.name ?? `C${k + 1}`),
    title: String(x.title ?? x.name ?? x.description ?? ''),
    status: normStatus(x.status ?? (x.pass === true ? 'PASS' : x.pass === false ? 'FAIL' : '')),
    reason: String(x.reason ?? x.message ?? x.error ?? ''),
    evidence: asList(x.evidence ?? x.evidencePaths ?? x.artifacts),
    observed: x.observed ?? null,
    expected: x.expected ?? null,
    sideEffects: x.sideEffects ?? null,
    durationMs: Number.isFinite(Number(x.durationMs)) ? Number(x.durationMs) : null,
    assertionHash: x.assertionHash ?? x.assertHash ?? null,
  }))
  return { meta, cases }
}

// ---------- 跑一轮 ----------
function runOnce() {
  if (inputArg) {
    const p = resolve(inputArg)
    if (!existsSync(p)) die(`找不到结果文件: ${p}`)
    return { origin: 'input', json: parseJsonFile(p), mtime: statSync(p).mtimeMs }
  }
  let r
  const env = { ...process.env, ARCH_RUN_ID: runId, ARCH_GATE_STARTED_AT: String(gateStart) }
  if (stressMode) env.ARCH_STRESS = '1'
  if (runCmd) {
    r = spawnSync(runCmd, { cwd: project, shell: true, encoding: 'utf8', timeout: 900000, maxBuffer: 64 * 1024 * 1024, env })
  } else {
    const a = [contractFile]
    if (adapterArg) a.push(resolve(adapterArg))
    r = spawnSync(process.execPath, a, { cwd: project, encoding: 'utf8', timeout: 900000, maxBuffer: 64 * 1024 * 1024, env })
  }
  if (r.error) throw Object.assign(new Error(r.error.message), { exec: true })
  const out = (r.stdout || '').trim()
  const j = parseJsonOrNull(out)
  if (!j) throw Object.assign(new Error(`执行器没吐有效 JSON（exit ${r.status}）: ${(r.stderr || out).slice(0, 500)}`), { exec: true })
  return { origin: 'spawn', json: j }
}

// ---------- 新鲜度 ----------
// spawn 由本 gate 亲自起进程，进程活着本身就是"本次运行"的证明，不靠执行器自觉上报。
// input 只能靠时间窗口：文件必然早于 gate 启动，所以用年龄，而不是"晚于启动"。
function checkFresh(parsed, origin) {
  if (origin === 'spawn') {
    const rid = parsed.meta.runId
    if (rid && rid !== runId) return { fresh: false, why: `执行器上报 runId=${rid}，不是本次 ${runId}（串了别处的运行）` }
    return { fresh: true, why: '' }
  }
  const st = parsed.meta.startedAt
  if (st == null) return { fresh: false, why: '结果里没有 startedAt，无法证明它是什么时候跑的（加上 startedAt 或改用 --run）' }
  const t = Number.isFinite(Number(st)) && String(st).length > 10 ? Number(st) : Date.parse(String(st))
  if (!Number.isFinite(t)) return { fresh: false, why: `startedAt 无法解析: ${st}` }
  const age = Math.round((gateStart - t) / 1000)
  if (allowStale) return { fresh: false, why: `旧结果 ${age}s 前生成（--allow-stale 只放行分析，不签 PASS）` }
  if (age > maxAge) return { fresh: false, why: `结果生成于 ${age}s 前，超出 ${maxAge}s 新鲜窗口` }
  return { fresh: true, why: '' }
}

// ---------- 必跑面 ----------
function loadExpected(spec) {
  if (!spec) return null
  const p = resolve(spec)
  if (existsSync(p)) {
    const j = parseJsonFile(p)
    const arr = Array.isArray(j) ? j : (j.ids || j.cases || j.expected || [])
    return arr.map(x => (typeof x === 'string' ? x : String(x.id ?? x.name))).filter(Boolean)
  }
  return String(spec).split(/[,\s]+/).filter(Boolean)
}
let baseline = null
if (existsSync(baselinePath)) {
  try { baseline = parseJsonFile(baselinePath) } catch (e) { die(`基线文件坏了: ${e.message}`) }
}
const expectedArg = loadExpected(val('expected'))
const expectedIds = expectedArg || (baseline?.ids?.length ? baseline.ids : null)

// ---------- 跑 ----------
const runs = []
for (let k = 0; k < repeat; k++) {
  try {
    const r = runOnce()
    const parsed = normalize(r.json)
    runs.push({ ok: true, origin: r.origin, ...parsed, fresh: checkFresh(parsed, r.origin) })
  } catch (e) {
    if (e.exec) die(`执行器异常: ${e.message}`)
    die(`执行器输出不符合契约: ${e.message}`)
  }
}
if (!runs.length) die('没有产生任何运行结果')

const stale = runs.find(r => !r.fresh.fresh)
if (stale && !allowStale) {
  // 没本次证据就是没证据，直接阻断，别拿旧绿灯顶
  const msg = [`结果不新鲜：${stale.fresh.why}`, '（要诊断可以加 --allow-stale，但它永远不给 PASS）']
  console.error(msg.join('\n'))
}

// ---------- 汇总 ----------
const idsInOrder = []
const seen = new Set()
const pushId = id => { if (!seen.has(id)) { seen.add(id); idsInOrder.push(id) } }
if (expectedIds) expectedIds.forEach(pushId)
else for (const r of runs) r.cases.forEach(c => pushId(c.id))

const titleOf = id => runs.flatMap(r => r.cases).find(c => c.id === id)?.title || ''

let anyEvidenceMissing = false
const rows = idsInOrder.map(id => {
  const hits = runs.map(r => r.cases.find(c => c.id === id))
  const statuses = hits.map(h => h?.status ?? 'BLOCKED')
  const uniq = new Set(statuses.filter(s => s !== 'BLOCKED'))
  const flaky = uniq.size > 1 && uniq.has('PASS')
  let status
  if (statuses.includes('BLOCKED')) status = 'BLOCKED'
  else if (flaky) status = 'FLAKY'
  else if (statuses.includes('FAIL')) status = 'FAIL'
  else status = 'PASS'

  const first = hits.find(Boolean) || { title: '', reason: '', evidence: [] }
  const evidence = [...new Set(hits.flatMap(h => h?.evidence || []))]
  const reasonBase = first.reason || hits.map(h => h?.reason).find(Boolean) || ''

  if (status === 'PASS' && requireEvidence && evidence.length === 0) {
    status = 'BLOCKED'
    anyEvidenceMissing = true
    return { id, status, flaky: false, title: first.title, reason: '判 PASS 但没交证据（--require-evidence）', evidence, durationMs: first.durationMs }
  }
  return {
    id, status, flaky,
    title: first.title,
    reason: status === 'BLOCKED' && !first.title ? '本轮没产出该 case' : reasonBase,
    evidence,
    observed: first.observed ?? null,
    expected: first.expected ?? null,
    sideEffects: first.sideEffects ?? null,
    durationMs: first.durationMs ?? null,
    assertionHash: first.assertionHash ?? null,
  }
})

const anyBlocked = rows.some(r => r.status === 'BLOCKED')
const anyFail = rows.some(r => r.status === 'FAIL')
const anyFlaky = rows.some(r => r.status === 'FLAKY')
// --allow-stale 只决定"能不能拿旧结果看明细"，不能决定"旧结果算不算证据"：永远不算。
const staleBlocked = !!stale

// 契约摘要：ID + 标题 + 契约文件内容 + 运行命令
function digestOf(ids, titles) {
  const h = createHash('sha256')
  h.update(ids.slice().sort().join('\u0000'))
  h.update('\u0000' + ids.map(id => titles[id] || '').join('\u0000'))
  if (contractFile && existsSync(contractFile)) h.update('\u0000' + createHash('sha256').update(readFileSync(contractFile)).digest('hex'))
  if (runCmd) h.update('\u0000' + runCmd)
  return h.digest('hex').slice(0, 16)
}
const titles = Object.fromEntries(rows.map(r => [r.id, r.title]))
const digest = digestOf(rows.map(r => r.id), titles)
const contractChanged = !!(baseline?.contractDigest && baseline.contractDigest !== digest)
const baselineBlocked = requireBaseline && !baseline

let overall, exitCode
if (baselineBlocked || staleBlocked || anyBlocked) {
  overall = 'IDEA_BLOCKED'; exitCode = 2
} else if (stressMode && anyFail) {
  overall = 'STRESS_FAIL'; exitCode = 4
} else if (anyFail) {
  overall = 'CONTRACT_FAIL'; exitCode = 1
} else if (anyFlaky) {
  overall = 'STRESS_FAIL'; exitCode = 4
} else if (contractChanged && !acceptContractChange) {
  overall = 'CONTRACT_FAIL'; exitCode = 1
} else {
  overall = 'PASS'; exitCode = 0
}

// 冻结基线（只冻绿的，别把红的标准冻成"已接受"）
const baselineBody = () => ({
  version: 2,
  createdAt: new Date().toISOString(),
  runId,
  ids: rows.map(r => r.id),
  cases: rows.map(r => ({ id: r.id, title: r.title, assertionHash: r.assertionHash ?? null })),
  contractDigest: digest,
  appVersion: runs[0].meta.appVersion ?? null,
})
let froze = false
let approved = false
if (flags.has('freeze')) {
  if (overall !== 'PASS') {
    console.error('当前不是 PASS，拒绝冻结基线（把没过的结果冻成基线等于自欺）。')
  } else {
    const body = baselineBody()
    writeFileSync(baselinePath, JSON.stringify(body, null, 2) + '\n', 'utf8')
    froze = true
    baseline = body
  }
}
// 明确批准过一次契约变更就落进基线，否则下轮又红，人会开始无脑加参数
if (contractChanged && acceptContractChange && overall === 'PASS') {
  const body = baselineBody()
  writeFileSync(baselinePath, JSON.stringify(body, null, 2) + '\n', 'utf8')
  approved = true
  baseline = body
}

// ---------- 排障建议 ----------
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
  { re: /evidence|证据|stale|新鲜|baseline|基线/i,
    meaning: '这轮没拿到属于本次运行的证据——不是行为不合格，是没资格判行为。',
    fix: '执行器补 startedAt/runId 与 evidence 字段；用 --run 真跑一遍再判；基线用 --freeze 重建。' },
  { re: /timeout|slow|latency|性能|memory|leak|泄漏/i,
    meaning: '负载下不塌、不泄漏、不抖。',
    fix: '查并发上限、清理资源、重试退避；重复跑对比结果稳定性。' },
]
const DEFAULT_ADVICE = { meaning: '看 reason 原话里断言的第一个不满足项。', fix: '按断言线索定位对应实现，改根因，别改断言。' }
const adviceFor = r => ADVICE.find(a => a.re.test(`${r.id} ${r.title} ${r.reason}`)) || DEFAULT_ADVICE

// ---------- 复跑命令 ----------
// 复跑命令里的路径一律写绝对：报告被转发或换个 cwd 再跑时，相对路径就找不着了。
const rerunArgs = [`--project "${project}"`]
if (runCmd) rerunArgs.push(`--run "${runCmd}"`)
else if (contractFile) rerunArgs.push(`--contract "${contractFile}"` + (adapterArg ? ` --adapter "${resolve(adapterArg)}"` : ''))
else rerunArgs.push(`--input "${resolve(inputArg)}"`)
rerunArgs.push('--require-evidence')
if (stressMode) rerunArgs.push('--stress')
const rerun = `node "${process.argv[1]}" ${rerunArgs.join(' ')}`

// ---------- 报告 ----------
const pad = s => String(s).padEnd(9)
const L = []
L.push('# Agent 行为验收报告', '')
L.push(`- 总体判定：**${overall}**（退出码 ${exitCode}）`)
L.push(`- runId：\`${runId}\``)
L.push(`- gate 启动：${gateStartedAt}`)
L.push(`- 项目：${project}`)
L.push(`- 执行器：${inputArg ? 'input ' + resolve(inputArg) : runCmd ? runCmd : contractFile + (adapterArg ? ' + ' + resolve(adapterArg) : '')}`)
L.push(`- 重复：${repeat} 次`)
L.push(`- 新鲜度：${stale ? `**不新鲜** —— ${stale.fresh.why}` : '本次运行产生'}`)
L.push(`- 必跑面：${expectedArg ? '`--expected` 声明 ' + expectedArg.length + ' 条' : baseline ? '冻结基线 ' + baseline.ids.length + ' 条' : '未冻结（各轮并集，非发布依据）'}`)
L.push(`- 契约摘要：\`${digest}\`${contractChanged ? ' —— **与基线不一致**' + (acceptContractChange ? '（已批准变更）' : '，需独立批准') : ''}`)
L.push(`- 压力档：${stressMode ? '已启用' : repeat > 1 ? `重复 ${repeat} 轮（稳定性检查）` : '**未测**'}`)
L.push(`- 证据要求：${requireEvidence ? '每条 PASS 必须带 evidence' : '未强制'}`)
if (froze) L.push(`- 基线：已冻结 → \`${baselinePath}\``)
if (approved) L.push(`- 契约变更：已批准并写回基线 \`${baselinePath}\``)
L.push(`- 复跑：\`${rerun}\``, '')

L.push('## 总览', '', '| case | 状态 | 标题 | 证据 |', '|---|---|---|---|')
for (const r of rows) {
  L.push(`| ${r.id} | ${r.status}${r.flaky ? '（抖动）' : ''}${r.status === 'BLOCKED' && anyEvidenceMissing && !r.evidence.length && r.reason.includes('证据') ? '（无证据）' : ''} | ${r.title} | ${r.evidence.length || '—'} |`)
}
L.push('')

L.push('## 逐条', '')
if (overall === 'PASS' && !contractChanged) L.push('全部 PASS。', '')
for (const r of rows) {
  if (r.status === 'PASS' && !r.flaky) {
    if (!r.evidence.length) continue
    L.push(`### ${r.id}${r.title ? ' — ' + r.title : ''}`, '')
    L.push(`- 状态：PASS${r.durationMs != null ? `（${r.durationMs}ms）` : ''}`)
    L.push(`- 证据：${r.evidence.map(e => `\`${e}\``).join('、')}`)
    L.push('')
    continue
  }
  const a = adviceFor(r)
  L.push(`### ${r.id}${r.title ? ' — ' + r.title : ''}`, '')
  L.push(`- 结果：${r.status}${r.flaky ? '（多次运行结果不稳定 = 抖动）' : ''}`)
  L.push(`- 原话：${(r.reason || '（无）').replace(/\s+/g, ' ')}`)
  if (r.expected != null || r.observed != null) {
    L.push(`- 期望：${JSON.stringify(r.expected)}`)
    L.push(`- 实观：${JSON.stringify(r.observed)}`)
  }
  if (r.sideEffects != null) L.push(`- 副作用：${JSON.stringify(r.sideEffects)}`)
  if (r.evidence.length) L.push(`- 证据：${r.evidence.map(e => `\`${e}\``).join('、')}`)
  L.push(`- 这条在考什么：${a.meaning}`)
  L.push(`- 修法方向：${a.fix}`, '')
}

L.push('## 下一步', '')
if (exitCode === 0) {
  L.push('1. 本次证据可签发布。要压稳定性：`--stress --repeat 5 --require-evidence`。')
  L.push('2. 还没冻结必跑面就补 `--freeze`；冻结后 ID 或断言被改，gate 会直接拦。')
} else if (exitCode === 3) {
  L.push('1. 这是执行器自己的问题（找不到、跑不起来、吐不出 JSON），不是应用不合格；先把执行器修好。')
} else {
  L.push(`1. 按上面逐条修实现（不是改断言），改完重跑：\`${rerun}\``)
  L.push('2. 同一 case 连续 3 轮同样 reason：停手，带矛盾点问人。')
  L.push('3. 没有运行时证据的 case 不要标 PASS，也不要降级成 SKIP 绕过 gate。')
  if (staleBlocked) L.push('4. 结果不新鲜：用 `--run` 现场跑，或让执行器输出本次的 `startedAt` / `runId`。')
  if (baselineBlocked) L.push('4. 没有基线：先跑一次全绿再 `--freeze`。')
  if (contractChanged && !acceptContractChange) L.push('4. 契约摘要和基线不一致：确属合法变更才加 `--accept-contract-change`，否则查谁动了断言。')
  if (!stressMode) L.push('5. 压力档未测：`--stress --repeat 5` 跑一遍再声称稳定。')
}
writeFileSync(outFile, L.join('\n') + '\n', 'utf8')

if (jsonFile) {
  writeFileSync(jsonFile, JSON.stringify({
    runId, gateStartedAt, overall, exitCode, project, digest,
    freshness: stale ? { fresh: false, why: stale.fresh.why, accepted: allowStale } : { fresh: true },
    baseline: baseline ? { path: baselinePath, digest: baseline.contractDigest, changed: contractChanged } : null,
    stress: { mode: stressMode, repeat },
    cases: rows,
  }, null, 2) + '\n', 'utf8')
}

console.log(`总体：${overall}（退出码 ${exitCode}）runId=${runId}`)
if (stale) console.log(`  新鲜度：不新鲜 —— ${stale.fresh.why}`)
for (const r of rows) console.log(`  ${pad(r.id)} ${r.status}${r.flaky ? ' 抖动' : ''}  证据${r.evidence.length}  ${r.title}`)
if (!stressMode && exitCode === 0) console.log('  压力档：未测（要绿上加绿就跑 --stress --repeat 5）')
console.log(`报告：${outFile}${jsonFile ? `\n机读：${jsonFile}` : ''}`)
process.exit(exitCode)
