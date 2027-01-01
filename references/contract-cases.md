# 12 条契约 case 详解（修 bug 时对照用）

每条格式：考什么 → 契约怎么判 → 常见假实现 → 修法方向。

用法上三条硬规矩：ID 一旦冻结就别改（改名等于删掉一条必跑 case，gate 会判 BLOCKED）；每条 case 除了 `reason` 还要能给出 `evidence`（观测文件、事件流片段、请求记录），别只写一句"通过了"；判据里的数字（并发数、副作用次数、计数器值）要出现在 `expected` / `observed` 里，出红单时人是靠这两个对账的。

## G01 图拥有派生权，不靠 depth 截断
考：只有当前图里有的节点能被派生，图外派生请求必须拒绝，同节点按 key 只提交一次。
判：committed 的节点集合 == 图节点集合；denied 里含 `not-in-graph`；提交 key 无重复。
常见假实现：用 depth 层数当闸门，图外请求 pass；同一节点重复事件被提交两次。
修：派生入口加图成员校验 + key 去重。

## G02 真 fan-out / fan-in，逆序完成不串台
考：两个分支真并行，完成顺序可以乱，join 只收一次，且值对得上节点。
判：peakConcurrent == 2；joinInputs 与 releaseOrder 逆序后仍逐条对得上 {node, value}；joinCalls == 1。
常见假实现：顺序执行（并发=1）；首个完成就合并；合并结果错位串台。
修：join 等全部分支完成（计数/收集），按 node 键存值。

## G03 显式路由、子图、循环预算可判定
考：路由只启动选中的分支；子图内的循环到 iteration_limit 必须停。
判：unselectedStarts == 0；nestedIterations == maxIterations；reason == 'iteration_limit'；finalState == 'failed'。
常见假实现：未选中的分支也启动；循环不收敛时无限转；退出不给 reason。
修：路由前置判断；循环预算按 iteration 计数触发退出。

## G04 已失败的必需分支不能被 join 包装成成功
考：必需分支失败后，join 不许被调用，终态 failed，能指出失败节点。
判：joinCalls == 0；finalState == 'failed'；failedNode == 'motion'。
常见假实现：join 拿到 undefined 还继续合并、把失败当成功。
修：错误向上传播，join 前做失败门禁。

## P01 提交与通知之间崩溃：不重做，也不漏通知
考：进程 A 在"已提交未通知"处被 kill；进程 B 恢复：不重跑同节点、不重复提交、通知补发、最终 completed。
判：writerPid != recoveryPid；light:0 的 attempt / committed / 通知各只出现一次；finalState == 'completed'。
常见假实现：恢复时从头跑（attempt 两次）；通知随崩溃丢失；通知重复发。
修：提交落盘 + outbox 重放；恢复时按 key 判已提交。

## P02 领走邮箱但未提交就崩溃：按消息 ID 恢复
考：邮箱消息领走但节点未提交时崩；恢复后所有消息都提交且不重复。
判：两个进程；committedMessageIds == ['edit:1','edit:2']；finalState == 'completed'。
常见假实现：领取就删消息（崩溃即丢）；重复投递被再执行一次。
修：领取不删（或标记 in-flight）；提交按消息 id 幂等。

## P03 外部副作用结果未知：无幂等协定不自动重放
考：副作用已发生但回执没拿到就崩；sink 不支持幂等时，不重放，交给人/对账。
判：effects == 1；finalState == 'needs_reconciliation'。
常见假实现：恢复即重试副作用（effects=2）；擅自当成功继续。
修：副作用前写 intent，拿到回执写 result；不确定状态进 needs_reconciliation。

## H01 请人确认是可恢复节点，不是占槽等待的 Promise
考：等确认期间不占并发槽；别的就绪节点能跑；重启后待确认状态不丢；重复/过期答案不被接受；同意前无副作用；最终 completed。
判：slotsWhileWaiting == 0；independentCompletedBeforeAnswer == true；effectsBeforeApproval == 0；effects == 1；staleAnswersAccepted == 0；终态 completed。
常见假实现：用 Promise 挂起占槽；重启后审批状态丢；旧答案被接受。
修：审批做成可持久化的挂起节点，等待时释放槽位。

## H02 拒绝不是确认，不能触发动作
考：人拒绝后不产生副作用，终态不是 completed，reason=human_rejected。
判：effects == 0；reason == 'human_rejected'；finalState != 'completed'。
常见假实现：拒绝后仍执行；拒绝被当成默认同意。
修：拒绝走独立分支，短路后续工具调用。

## O01 / O02 / O03 三种终止条件独立且可复盘
考：round_limit（轮数）、stall_limit（停滞）、reset_limit（重置）各自独立计数、到上限即终止；事件可复盘。
判：reason 对应三种之一；finalState != completed；对应计数器 == 预算值；events 有 terminal 且 reason 一致；事件 id 无重复；durationMs/tokens 有限且 >= 0；counters.rounds 是非负整数。
常见假实现：三个条件共用一个计数器或互相牵连；终止没有 terminal 事件；事件 id 重复没法复盘。
修：三种终止条件各自计数、各自触发，终止时写 terminal 事件并把观测数据落全。

## ID 稳定性、断言指纹与基线

- **ID 是身份，不是序号**：`G01`、`P01`、`H02` 这些编号被基线记住。改编号、拆一条成两条、把两条并成一条，都会让 gate 认不出必跑面；要动就先 `--freeze` 重建基线并说明理由。
- **断言指纹**：执行器可以给每条 case 一个 `assertionHash`（对该条断言文本取 hash）。gate 会把指纹连同 ID、标题、契约文件摘要一起冻进基线，之后断言被悄悄放宽就能看出来。
- **防降标的真相**：同一批改动里既改断言又改指纹，不算防降标——因为两边一起变，基线照样对不上时你只需要点一次 `--accept-contract-change`。所以批准变更要单独一次、有人看过 diff 的动作。
- **先证明断言会红**：新写的 case 先故意喂一个错结果（比如界面说切到了 B，实际请求还发给 A），确认它真能判 FAIL。从头到尾没红过的断言，等于没有断言。
- **只冻绿的**：gate 在非 PASS 时拒绝 `--freeze`。把红的结果冻成基线，就是给不存在的行为发证书。
