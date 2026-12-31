# Changelog

## 本地补丁 v39 — 2026-12-19（跨重启恢复 + 代际墓碑 + 内存/协议优化）

1. `lingxi-recovery.json` 持久化补领冷却 `recoveryAt` 与奖励入账窗口 `pendingGrantUntil`；锁内修改、跨进程快照替换，重启后仍遵守节流。
2. `claimDeniedCleared`、`claimBlockedCleared`、`servedByCleared` 改为代际时间戳墓碑，只屏蔽旧记录；外部清除按磁盘快照传播。
3. loader 不再 `Request.clone().text()`，减少大输入/图片的一份完整内存复制。
4. SSE 与任务响应识别嵌套 `{error:{code,message}}`，不再把嵌套权限错误当正常帧。
5. 锁默认等待窗口保留 1.5s：实测 250ms 会在 4 进程并发下导致正常写入失败，因此未采用牺牲正确性的缩短方案；显式 `waitMs` 仍支持有界失败关闭。
6. 新增 `probe-wps-v39-optimizations.mjs`：Node/Bun 均 10/10；v23-concurrent 5/5，v20–v38 核心回归通过。

## 本地补丁 v38 — 2026-12-19（默认不限制用户输入/输出/参考图片）

1. 默认不再启用插件自己的请求体硬上限，不再因本地阈值提前返回 `request_too_large/context_length_exceeded`。
2. 默认不截断、不丢弃、不压缩用户消息、工具定义或参考图片，用户 `max_tokens` 原样透传；上游是否接受由上游实际响应决定。
3. 仅当显式设置 `MAGPIE_LINGXI_BODY_LIMIT=1` 时才启用 v37 的模型预算、压缩与本地 413 保护；既有 v37 测试通过该开关继续覆盖。
4. 新增 `probe-wps-v38-passthrough.mjs`：Node/Bun 均 5/5，覆盖 400KB tools 不拒绝、输出 max_tokens 透传、图片结构不变、17MiB 输入原样到达 mock 上游。v20–v37 核心回归通过。

## 本地补丁 v37 — 2026-12-19（413 根因 + 高危事务/并发/超时/错误分类修复）

1. **413 修复**：原始请求体 16MiB 仅作解析保护；模型上下文按实际上下文、输出预留和 tools 开销分别计算，未知模型仍保守 320KB。旧版 640KB 提前拒绝不再发生。
2. **上下文裁剪**：优先占位最老工具结果（保留最近 3 条和 tool_call_id），再按历史顺序省略；system、最新 user 不做内容截断；本次 `max_tokens` 纳入预算；实时模型目录同步上下文元数据。
3. **事务**：claimDenied/taskDone 的读→改→写全部在同一把锁内；外部变更以磁盘快照替换，支持 per-key 删除和跨进程清除传播；成功领取写永久完成台账。
4. **锁**：唯一 owner token + 心跳，过期回收后旧持有者不得误删新锁；自动补领与签到共用账号锁；固定 24h 补领截止不滑动；回退 kdocs 后查询与领取同域；风控清除墓碑增加代际时间戳，不吞另一进程后来新写风控。
5. **聊天可靠性**：主聊天响应头超时 + 响应体 chunk 空闲看门狗；CDP 建连和本地 `/json/*` 加超时；最终 SSE 错误帧后关闭客户端流，非流式错误取消 reader。
6. **账号路由**：备用账号错误按实际执行账号处理；支持 A→B→C 有界逐个回退；代答归因按 attempt 关联，不再被并发/无关成功误确认。
7. **错误语义**：PermissionDenied+额度文案先判额度，不误记账号风控；普通 429 保留状态与 rate_limit_error；空 messages/input 在副作用前 400；HTTP200 任务对话错误帧不判成功；执行状态写实际 run.base。
8. **其它**：allOf 合并 properties/required；Cookie 导入严格官方域且同 host 配对 sid/uid；成功后的簿记失败不改报成功；幂等签到不虚报新增额度；run 幂等键随机化且仅 401/404 换域；cowork reasoning 只补 suffix。
9. **验证**：v37-context 10/10、v37-hardening 19/19（Node+Bun），v33 23/23、v32 17/17、v31 10/10、v30 15/15、v29 16/16、v25 12/12、v27 10/10+6/6、v24 9/9、v20 7/7、v23 9/9、v23-concurrent 5/5、v15 6/6、v16-claim 3/3、stream 全部通过。

## 本地补丁 v36 — 2026-12-18（群聊WS错误透传 + SSE错误识别 + 补领退避）

1. 群聊 WS 不再吞掉上游失败原因：`PermissionDenied` / `40301` / `无权限` 会写进返回消息；WS error/close/timeout 都有明确原因。
2. 任务对话 HTTP 200 的 JSON/SSE 业务错误帧不再被当作“对话 ✓”；`runTaskConversation` 与 AIGC 专家兜底都会识别并判失败。
3. 群聊动作失败的任务不再进入 24 小时补领队列；完成时同步移除旧失败 key，只保留 claimable 或动作成功的任务。
4. 补领遇到 403/PermissionDenied 后按约 6 小时冷却再试，不再 10–30 分钟反复撞；补领优先使用最新登录 Cookie，重登后旧 timer 不锁死旧 sid。
5. `waitSessionCompleted` 增加请求超时。
6. 验证：`probe-wps-v33.mjs` 23/23（Node/Bun），v20–v33 全套回归通过。

## 本地补丁 v35 — 2026-12-18（宿主原生「立即签到」入口也全自动做事）

1. 根因：宿主账号行原生按钮调用 `auth.checkin(getAuth, provider)`，不经过插件卡片 `auth.action`，旧代码把它当自动模式（`claimOnly`），所以仍提示“自动模式不执行需要消耗智点的任务”。
2. `auth.checkin` 无参数 / 宿主 provider-info 调用改为手动强授权：执行新手任务、领取奖励、忽略余额/旧风控/旧 6h 拒绝冷却；卡片 action 仍显式传 `forceTasks:true`。
3. 保留显式语义：`{claimOnly:true}` 或 `{allowTaskActions:false}` 仍只领不花；`{allowTaskActions:true}` 执行任务但遵守冷却；纯自动调用测试改用 `claimOnly:true`。
4. 验证：`probe-wps-v33.mjs` 17/17（新增宿主原生 checkin 入口三项任务与领取）、v20 7/7、v24 9/9、v25 12/12、v27 10/10、v29 16/16；v20–v33 全套回归通过。

## 本地补丁 v34 — 2026-12-18（签到按钮始终返回 + 账号区去注解）

1. `usage` 始终返回 `actions: [{ id:"checkin", label:"立即签到" }]`，不再因 `cardActions` 推测或 `checkinDue` 为 false 而没有按钮；签到完成后按钮仍保留。
2. 移除账号区所有插件注解：不再输出「每日签到」「账号状态」「测试模型」「额度补充」「到期作废」等说明窗口，也不再写「点立即签到处理」「曾领取被拒」「上游限制中」等文案。
3. 账号区只保留实际额度数据窗口：`智点` 与 `临时积分`（到期日）。
4. 验证：v24 9/9、v25 12/12、v29 16/16、v33 15/15；v20–v33 全套 Node 回归及 Bun v24/v31/v33 通过。

## 本地补丁 v33 — 2026-12-18（手动签到明确授权 + 拟人串行节奏 + 自动补领）

1. 手动卡片/按钮「立即签到」传入 `forceTasks`：不再被余额门槛、风控休止标记、旧尝试冷却或 6 小时领取拒绝记录挡住；自动签到仍保持只领不花。
2. 三项新手任务严格串行（同账号 checkin 锁仍在），顺序随机、每个任务文案不重复；加入随机反应延迟、项间非均匀停顿（偶发长停顿）、任务间/领取间随机点击间隔。
3. 手动任务完成后对上游状态延迟最多轮询 5 轮；可领任务领取顺序也随机；成功领取后清除对应旧 403 记录与无剩余拒绝时的历史封阻提示。
4. 新增持久化待领取队列 `lingxi-pending-claims.json`：手动任务完成后仍未领到的任务在 24 小时窗口内按随机退避自动补查/补领（宿主 WPS 自动签到关闭时也不依赖次日触发）；补领与手动签到共用同账号锁，进程重启后从队列恢复定时器。
5. 新增 `probe-wps-v33.mjs`：Node 与宿主 Bun 均 15/15；覆盖低余额+风控+旧 6h 拒绝+旧尝试冷却仍执行、每日 403 后任务继续、延迟状态轮询补领、持久队列自动补领、随机顺序、串行并发=1、文案不重复、自动签到不花钱、停顿分布。v20–v32 全套回归通过。

## 本地补丁 v32 — 2026-12-15（状态锁失败关闭 + 写失败事务回滚）

1. `withFileLockSync` 获取锁失败时抛出 `STATE_LOCK_TIMEOUT`，不再退化为无锁写入。
2. 新增 `runStateSave` / `persistStateJson`：关键状态保存失败向上抛错；所有状态在失败后重新加载磁盘最后一致版本，回滚未保存的内存新增/删除。观察性额度台账与代答归因回滚后返回 `false`，不阻断对话。
3. 修复 `writeStateJson` 的底层边界：临时文件写入失败时不再尝试 rename，避免异常路径覆盖正式状态文件。
4. 新增 `probe-wps-v32.mjs`：Node 与宿主 Bun 均 17/17；覆盖锁超时不写、关键状态抛错、内存回滚、磁盘保持不变、故障解除后同进程恢复。v20–v31 核心回归与 stream/CDP/JSON 边界全部通过。


## 本地补丁 v27.1.3 — 2026-12-12 20:55（CDP 超时 + 非法请求体边界）

1. `cdpConnect` 增加 per-request 默认 30 秒超时；连接关闭/错误时清空 pending；
   `send` 本地发送失败也不再挂起。开页/登录里的 `Network.enable`、`setCookie`、
   `Page.navigate` 不会再因浏览器不回包而永久等待。
2. 网关 loader 对**非空非法 JSON 请求体**返回 `400 invalid_request`，不再吞成 `{}` 后继续打上游。
3. 新增 `audit-v2713-boundaries.mjs`：非法 JSON 得 400 且 0 次上游；本地真实 WS 服务器
   不回包时 `Page.navigate` 按超时 reject（80ms 测试）。
4. 全面回归：v6/v7/v11/v12/v14/v15/v20/v21/v22/v23/v23-concurrent/v24/v25/v27 两批、
   WS 三终态、真实开页 uid 1941375969（uidMatch=true）全绿。v8/v13/v17/v18/v19 仍为
   已记录的旧断言/异步语义冲突，不算新回归。
5. 已知未修：identity 以整段 Cookie 哈希为键，换 sid 重登仍会重置本地状态；多进程状态合并
   是 last-writer-per-key 而非事务锁；真实上游流式计费/风控/审计行为无法离线证明。

## 本地补丁 v27.1.2 — 2026-12-12 19:20（群聊超时终态修复）

全面复核时用 FakeWS 隔离实验实锤：`runGroupTaskConversation` 的 60 秒超时只
`ws.close()`，`onclose` 只清 timer，**不 resolve**；正常结束之外的任何关闭路径都会让
手动签到 Promise 永久 pending。已改为一次性 `finish()`：timeout/error/onclose 统一
`resolve(false)`，run.end/stream.end/done `resolve(true)`，且重复事件不会二次 settle。
验证：`audit-ws-timeout.mjs` timeout/run.end/error 三种终态均 settled=true、close=1；
v6/v7/v11/v12/v14/v15/v20/v21/v22/v23/v23-concurrent/v24/v25/v27-batch1/batch2 全绿；
v8 4/5、v13 5/5、v17 10/13、v18 13/14、v19 10/14 为已记录的旧断言/旧异步语义冲突，
不是本次回归。`node --check` 通过。

## 本地补丁 v27.1 — 2026-12-12 16:55（开页登录确认 + 变量作用域修复）

1. `openWithInjectedProfile` 导航后轮询最多 36 秒确认已登录（`pageLooksLoggedIn`：
   登录 URL/「立即登录|请登录|扫码登录|手机号登录」→false；须有已登录特征）才登记 profile。
2. 该账号浏览器已在跑时复用现有实例重新注入 Cookie + 导航，不再重复启动同 profile 进程；
   复用 profile 也走注入，确保显示当前账号；注入失败不写开页冷却。
3. **v27.1.1**：`loggedIn/lastError` 在内层 try 声明、外层引用导致 ReferenceError 被 catch 吞掉，
   表现是「开页恒 false 且无日志」。已把变量提到外层，并给 catch 加错误日志。
   修复后真实链路 `openTaskCenter` 对 uid 1933492856 返回 true，
   页面 DOM 为已登录任务中心（新任务/AI PPT/智点/下载客户端）。
4. 回归：batch1 10/10、batch2 6/6、v6 ALL PASS、v20 7/7、v21 12/12、v25 12/12、v24 9/9、v12 8/8；`node --check` 通过。

## 本地补丁 v27 — 2026-12-12 15:20（开页错号 / 领取状态机 / 节流与持久化加固）

全面只读审计后的分批修复（批1–批4），基线备份 `index.mjs.bak-v27pre`
（266,369 B，sha256 `46FC8D19C354CF8F9B8ECAFE48595B46C64F0D6855F287CAEAEC0C5207FE3ABB`）。

**批1 · 开页错号（用户主诉：登录后点签到，浏览器里积分永远 0、任务永远做完）**
1. 根因：`chromiumLogin` 用临时 profile 登录，成功后 `kill + rmSync` 删掉会话；
   `openTaskCenter` 却用 `cmd /c start` 打开**系统默认浏览器**（另一套 Cookie），
   于是看到的是旧账号/未登录页。auth metadata 里也没有任何 profile 信息可供复用。
2. 登录成功后把临时 profile 原子迁移到 `STATE_DIR/lingxi-browser/<identity>` 并落盘
   `lingxi-browser.json`（dir+exe）；Windows 用 `taskkill /T /F` 收进程树后再迁移，不再 rmSync。
3. `openTaskCenter` 改 async：有该账号 profile 就直接以 `--user-data-dir` 复用（会话仍在）；
   没有则走 CDP 注入：spawn 浏览器 → DevToolsActivePort → `Network.setCookie` 对
   `.wps.cn` 与 `.kdocs.cn` **双域**种 `wps_sid/uid` → 导航并 reload（单域种 Cookie 会因
   首页跨域重定向到 kdocs 而变成未登录）。浏览器保持打开，不再 kill。
4. `verifyCookie/verifyHost` 增加信封判定：HTTP200 但 `UserUnauthorized/PermissionDenied/
   result!=ok` 一律判无效，不再把受限/失效 Cookie 当登录成功。
5. 开页失败不再谎报「已打开」：spawn error 清冷却并返回 false，文案改为「未能自动打开浏览器…」。

**批2 · 领取状态机**
6. `noteClaimDenied` 只对 403 记拒绝；500/超时等临时故障不再进入 6 小时冷却。
7. 拒绝冷却改 **per-task_key** `{keys:{key:{at,code}}}`，兼容旧 `{at,keys:[],code}`；
   一个任务被拒不再压制其他任务，过期也按各自时间独立计算。
8. `tryRecoverCredits` 补到额度只清除**实际领到**的 key 的拒绝，不再整账号清空；
   文案去掉「已领过一轮，别再点」，改为「6 小时后可重试，或到任务中心手动领取」。
9. `taskResponseError` 识别 HTTP200 应用层失败（`result!=ok`/信封错误）并抛错，
   `completeOneTimeTasks` 不再把失败当 settled 而漏掉手动引导。

**批3 · 节流与资源**
10. 专家模式 AIGC、任务对话、群聊 WS 三条直连上游路径统一接入同账号 1500ms 节流
    （此前只有普通 chat 受限，任务动作可无限速连发）。
11. 群聊 WS `onerror` 补 close、新增 `onclose` 清 timer，异常/超时不再泄漏 socket。
12. `claimOnly && needSpend` 文案改为「自动模式不执行需要消耗智点的任务；点「立即签到」能手动处理」，
    不再误写「账号被上游限制」。
13. `isRisky` 余额未知时先后台读余额并返回 true，不再对新进程盲发付费复检探针
    （余额已知 >0 才按 10 分钟节流放行复检，保留 v16 的死锁修复）。

**批4 · 持久化加固**
14. `writeStateJson` rename 失败重试一次后**保留旧文件**并告警，删除 v23.1 的
    「先截断再写」覆盖回退（残缺读的来源）。
15. `loadCreditLedger` 接入 mtime 增量重读 + 解析成功才登记，别进程写的到期事件可见。

验证：`node --check` 通过；新增 `probe-wps-v27-batch1.mjs` **11/11**、
`probe-wps-v27-batch2.mjs` **6/6**；回归 v6 ALL PASS、v12 8/8、v20 7/7、v21 12/12、
v22 18/0、v23 6200 轮写读无残缺、v23-concurrent 1632 次读零残缺、v24 9/9、v25 12/12。
v17 10/13、v19 10/14 为 v25 有意语义冲突的旧断言（403→永久台账/「别再点」措辞），非新回归。
实时：插件 off/on + GUI 重启后 `/v1/magpie/quotas` 目标账号 wps-1933492856 显示
「今日签到领取被拒（上游 403 无权限）· 未完成新手任务 3 项 · 点「立即签到」处理」+ actions；
`openTaskCenter` 对 uid 1933492856 实际打开的页面 DOM 含 **957**（正确账号，非旧号 0）。
未替用户点击真实任务动作，未清除上游 403 限制。

已知限制（本次未改，见 AUDIT-wps-v27.md）：identity 以 sid 哈希为键，换 sid 重登会重置本地状态；
exhausted/recovery/pendingGrant 仍仅内存；流式计费与 tool-call 翻译未系统审计。

## 本地补丁 v26 — 2026-12-11 19:20（自动签到不再自动执行新手任务）

用户反馈新账号刚登录就被判定不可用。受控请求确认：目标 UID 1933492856 的
`agent-runtime/chat/completions` 在 `hy4-flash`、`qwen3.8_flash` 均返回上游
**HTTP403 `PermissionDenied / 无权限`**，不是余额不足；本地风险标记只是结果，不是根因。
同时发现自动签到实际会对 incomplete 的专家/群聊/客户端任务发起对话，和注释「不碰」不符。

1. `auth.checkin(getAuth, options)` 默认只领取每日奖励及上游 `claimable` 任务；不再自动执行
   会消耗额度的 `expert_mode/group_chat/download_client` 动作。发现确实需要手动处理的任务时，
   仍会自动打开默认浏览器任务中心（沿用同账号 10 分钟冷却），但不代替用户点击任务。
2. 只有用户点击卡片「立即签到」时，`auth.action` 才以 `{allowTaskActions:true}` 调用同一实现；
   显式设置 `MAGPIE_LINGXI_AUTO_TASKS=1` 才恢复旧的自动执行行为。
3. 保留余额不足、6 小时无进展冷却、按 task_key 的拒绝冷却和风控复检；没有清除上游限制，
   也没有把 957 智点伪报成可用。

验证：`node --check` 通过；v25 mock **12/12**（新增自动/手动隔离）、v20 **7/7**、v24 **9/9**、
v6 **ALL PASS**、v7/v11/v13/v21/v22/v23 通过。v8/v17/v19 仍有旧断言失败，v18 仍有既有
硬编码 UID 失败；未把这些旧测试包装成全绿。宿主 GUI 已重启加载 v26，实时额度接口仍如实
显示目标账号「上游限制中」；未替用户点击真实任务动作。

## 本地补丁 v25 — 2026-12-11 17:45（按 task_key 隔离领取拒绝；修复新账号「已领过一轮」误报）

用户反馈刚登录、尚未做任务的新账号仍显示「新手任务已领过一轮，别再点」。
只读探针证实：上游 `daily_check_in` 与三个一次性任务均为 `incomplete`，是面板把
账号级 daily 403 错误归并成了所有任务已完成，不是身份串号。

1. `noteClaimDenied` 不再把 403 写入永久 `taskDone`；新增 `claimDeniedKeys`，按任务
   独立记录 6 小时冷却。只有上游明确 `claimed` 才显示「新手任务已全部领取」。
2. 每日签到、每个一次性任务分别决定文案和卡片动作；daily 被拒不再隐藏其他任务，
   也不再输出「已领过一轮/别再点」。已签到但任务没领到时，首次仍可开一次任务中心，
   冷却期内不重复弹窗。
3. `completeOneTimeTasks` 按任务跳过拒绝冷却；上游明确 `incomplete` 时清除老版本误写
   的 done；`claimOnly` 改由真实对话风险 `isRisky(cookie)` 决定，daily 403 不再阻断
   其他任务动作。`tryRecoverCredits` 同样按任务遵守拒绝冷却。
4. 新增 `clearTaskDone` 与内部测试导出，未引入第三方依赖。

验证：`probe-wps-v25-mock.mjs` **10/10 PASS**；v12 **8/8**、v20 **7/7**、v24 更新文案断言后
**9/9**；v6/7/11/13/14/15/16/21/22/23 通过。v8/v17/v19 的部分旧断言仍要求「403→永久 done」
或旧「领不到」措辞，与本次有意修正相冲突；v72/v73 风控失败为既有问题，未借此宣称全绿。
宿主 `plugin off/on` 成功，GUI 重启后实时 WebView2 DOM 已确认新账号 `WPS_1795488312` 显示
「今日签到领取被拒 · 未完成新手任务 3 项 · 点『立即签到』处理」，且账号行存在可用
`button.ci-acct`「立即签到」。未替用户点击真实任务动作。

参考：[Coding2API](https://github.com/RobbsLuo/Coding2API) 的按任务状态、余额差确认和
失败退避设计；[magpie-wps-lingxi-guard](https://github.com/appoint233/magpie-wps-lingxi-guard)。
本次只借鉴状态判定与退避边界，没有重写调度器。

## 本地补丁 v24 — 2026-12-11 11:20（用量卡「立即签到」动作；最终查明账号行按钮被旧记录挡住）

1. `auth.usage` 在 `magpie?.cardActions` 时新增动作 `[{ id: "checkin", label: … }]`；
   签到已完成只剩新手任务时 label 改为「领取新手任务」，被 403 拒过的 6 小时内不重复邀请。
2. `auth.action({ id })` 与 `auth.checkin` 共用同一个真实领取实现，不另写一套。
3. 三处领取文案按宿主能力提示卡片动作或设置里的手动签到入口。

**最终根因更正**：用户截图的是供应商账号编辑页，其账号行按钮由宿主自动注入的
`checkinKey/checkinBy` 和 `checkinDue` 控制，并不是上面的 actions。新账号复用了
`wps-lingxi|wps-lingxi` 键，而旧账号当天失败记录仍在，宿主便认为今天无需再签到。
备份后定点删除该旧记录即可；另一账号的正常记录未动。

实时 WebView2 DOM 已核实：新账号 `checkins=true`、`checkinBy="plugin:wps-lingxi"`、
`checkinKey="wps-lingxi|wps-lingxi"`；2026-12-11 13:42:10 实际领取 **+1500**
（每日 +100、三个新手任务 +1400），当前 1,499/1,500。今天已领完，所以账号行按钮隐藏属正常。

验证：`probe-wps-v24-card-action.mjs` **9/9 PASS**；其余相关回归已跑，3 个旧失败
（v72/v73 风控请求、v18 硬编码首选 uid）用改前快照反证非 v24 引入。
最终核查文档：`D:\DSH工作区\codar-recon\AUDIT-wps-v24.md`。

## 本地补丁 v23 — 2026-12-11 09:44（读到半截 JSON 会让台账「永久瞎掉」；状态文件改原子写）

用户追问「还有漏洞吗」。v22 刚把六份台账改成按 mtime 重读，再审这条新代码本身，
发现 **v22 自己埋的一个失效路径**：

`refreshIfChanged` 原来**先登记 mtime，再让 loader 去读**。
若那一次读失败（Windows 上并发写入时读到半截内容，`JSON.parse` 抛错），
loader 已经置 `loaded = true`、mtime 也已登记 ⇒
**只要文件 mtime 不再变**（同一时间戳刻度内写完，或粗粒度文件系统），
这份台账就**永久读不到真实状态** —— 正是 v9/v19/v22 一直在修的那个「面板看不见」。

**反向对照实测**（`probe-wps-v23-mock.mjs`，用 `utimesSync` 把完整文件的 mtime
强制设回半截文件那一刻，精确复现 mtime 碰撞）：
- 旧快照 `index.mjs.bak-v22`：**4 FAIL**（领取被拒 / 永久历史 / 一次性任务 / 受限，四份台账全部瞎掉）
- 当前 v23：**9/9 PASS**（四份全部恢复可见）

修复：
1. `refreshIfChanged` 不再预先登记 mtime；新增 `commitStateMtime(file)`，
   **只有解析成功才登记**。读失败 ⇒ 下次调用仍判「有变化」并重试。七个 loader 全部接入。
2. 新增 `writeStateJson(file, obj)`：先写同目录 `.tmp-<pid>` 再 `renameSync`。
   `writeFileSync` 是「先截断再写」，别的进程可能正好读到半截；同目录 rename 原子，
   读者要么看到旧版本要么看到新版本。**八处状态写入全部改用它**
   （task-attempt / claim-denied / task-done / claim-blocked / autoopen / credit-ledger / risk / served-by）。
   导入追加 `renameSync`。

验证：v23 **9/9 PASS**（含 200 轮写读零残缺、无 `.tmp-` 残渣）；
v6–v22 全部回归 **TOTAL FAIL = 0**；宿主重载后真实面板正常、状态目录 `tmp leftovers=0`。

**过程教训（务必遵守）**：不要用 PowerShell 5.1 的 `Get-Content -Raw` + `Set-Content`
批量改这个文件 —— 它按 ANSI 读 UTF-8，会把中文注释弄乱并吞掉换行，
实测直接导致 `SyntaxError: Illegal return statement`。已从 `index.mjs.bak-v22` 完整还原
（哈希逐字节核对一致）后改用 `edit` 工具重做。

## 本地补丁 v22 — 2026-12-11 09:20（长驻进程读不到别进程后来写的状态 —— v9/v19 的修复其实只生效一半）

用户追问「深度思考全面确认无误了吗」，再查一轮，发现**前面几版共同的地基漏洞**：

六份落盘台账里**只有 `taskDone` 做了 mtime 增量重读**，其余五份
（`claimDeniedAt` / `claimBlocked` / `riskUntil` / `servedBy` / `taskAttemptAt` / `autoOpen`）
都是 `if (xxxLoaded) return` —— **一个进程只读一次**。

宿主面板与网关是**长驻进程**。于是：网关在面板首次读之后才记下的
「领取被拒 / 风控受限 / 谁代答 / 做任务冷却」，面板**永远看不到**。
表现就是 v9/v19 想修掉的那个假邀请又回来了：明明领不到，面板仍写「可领 +100」。
v20 的省钱冷却同理 —— 长驻网关读不到别进程刚记的冷却，照样再烧一轮。

**反向对照实测**（`probe-wps-v22-control.mjs`，只用 v21 就有的导出）：
- 旧快照 `index.mjs.bak-v21`：`first=null second=null` → **BLIND，漏洞复现**
- 当前 v22：`first=null second={"code":"403 无权限","label":"12-11"}` → **VISIBLE**

修复：
1. 新增共用 `refreshIfChanged(file, invalidate)` + `stateMtimes` Map，
   按文件 mtime 变化失效，代价一次 `stat`。六个 loader 全部接入；
   `taskDoneKeys` 里原来那段手写 stat 收敛进 `loadTaskDone`（删掉 `taskDoneMtime`）。
2. **改成增量重读后必须尊重「本进程主动清过」**，否则别进程一写文件，
   本进程刚解除的限制/归因就被磁盘旧条目**复活**（号能用了却又被跳过）。
   `loadRiskState` 补 `riskCleared` 跳过、`loadServedBy` 补 `servedByCleared` 跳过
   （其余四份本来就有 cleared 守卫）。
3. `_internal` 追加 `claimDeniedInfo / taskDoneKeys / isRisky / purgeServedByUid`，
   让跨进程可见性可以直接回归。

验证：`probe-wps-v22-mock.mjs` **18/18 PASS**（五份台账各自的「先读空 → 外部写 → 立刻看见」，
外加两条反面断言「已解除的限制/已清除的归因不得被磁盘复活」，以及 mtime 未变时结果稳定）。
注意 v16 复检逃生门：受限号每 `RISK_RECHECK_MS` 放行一发复检，所以新进程首次
`isRisky` 必然 false —— 那是设计，断言改用 `riskRemainingMin` + 第二发。
v6–v21 全部回归 FAIL=0；宿主重载后 14 号真实面板逐行核对无异常。

## 本地补丁 v21 — 2026-12-11 08:55（「由某号代答」必须等它真答成功；脏归因就地清除）

自查发现（真实面板证据）：`王靖` 一行写着「最近请求由 uid 1935454317 代答」，
而 uid 1935454317 正是**被上游限制、根本答不了**的那个号（`403 PermissionDenied`）。

根因：v18 把归因写在 `pickUsableCookie` **挑中候选的那一刻**
（`if (best) { takeLease(...); noteServedBy(cookie, best) }`），
但挑中 ≠ 答成功 —— 候选照样可能 403/429。于是面板把「其实被拒了」的号说成代答者。

修复：
1. 新增进程内 `pendingServe`（`原号 identity -> {original, actual, at}`，10 分钟自动丢弃）。
   挑中只记待确认，**`noteSuccess(actual)` 时才落盘归因** —— 成功才是证据。
2. `markRisk(cookie)` 末尾 `purgeServedByUid(extractUid(cookie))`：
   一个号被确认答不了，立刻作废所有把它当代答者的记录（含落盘）。
3. `servedByInfo()` 加 `isUidRisky(v.by)` 兜底（uid→受限，5 秒缓存）：
   **v18 遗留的脏记录在新进程读到时就地清掉**，不必等下一次 403。

验证：`probe-wps-v21-mock.mjs` **12/12 PASS**（仅挑中不落盘 / 答成功才落盘 /
本号自答成功清归因 / 跨进程可见 / B 被拒时绝不写成代答者 / B 放行后归因指向 B /
代答者被限制后归因立即作废且落盘 / 新进程读到脏记录也清掉）。
v6–v20 全部回归 FAIL=0。宿主重载后真实面板两条假归因已消失，
剩余 7 条均指向 uid 1929276942（该号余额确实在下降，是真答者）。

## 本地补丁 v20 — 2026-12-11 08:24（做任务冷却跨进程失效 = 每次签到白烧真智点）

举一反三排查模块级状态时发现：`taskAttemptAt`（`identity -> {at, progressed}`）**只在内存**。
它的用途是「上次做任务毫无进展 → 6 小时内不再重试」，而**做任务要真发对话、按 run 计费**。
宿主签到 / 网关 / CLI 是**不同进程**，每次都是新进程 ⇒ 这个冷却从来没生效过，
于是每次签到都再发一轮对话，白烧智点。与 v9/v13/v16 同一类错，但这个**要花钱**。

修复：落盘 `lingxi-task-attempt.json`（`loadTaskAttempt` / `saveTaskAttempt`，
沿用「并回磁盘旧记录 + 显式 cleared 集合」模式，TTL 仍是 `TASK_ATTEMPT_TTL_MS = 6h`）。
路径用**惰性** `taskAttemptFile()`，因为 `STATE_DIR` 在下方声明，
顶层 `const` 会 `ReferenceError: Cannot access 'STATE_DIR' before initialization`。

验证：`probe-wps-v20-mock.mjs` **7/7 PASS**（首次真发对话并落盘冷却 / 新进程不再重复烧 /
新进程明说「上次做任务无进展，6 小时内不再重试」/ 冷却期 claimable 照领 +400 /
任务翻转后清冷却并落盘 / TTL 过期后可再试）。
注：任务是否需要花钱看 `task.action`（`group_chat`/`expert_mode`/`download_client`），不是 `task_key`。

## 本地补丁 v19 — 2026-12-11 07:58（面板降噪 + 不再对领不到的号说「可领」）

用户报：「这一行给我加这么多标注干嘛」「新手任务明明领不了了，你还显示可以领」
「测试模型 本号有智点但不是首选…这种文字就没必要显示啊」。核实属实：

1. **一屏 14 个「临时积分」批次窗**。现在合成 1 窗：总额 + 最近到期 + `M-D→M-D 陆续到期`，
   近 48h 的到期作废并入同一窗（「不是被用掉」）。`MAGPIE_LINGXI_VERBOSE_BATCHES=1` 可恢复逐批。
2. **非首选号那条「测试模型」说明重复 14 遍**且无信息量 —— 直接删掉（首选号仍保留）。
3. **6h 备忘过期后又变回「今日未签到，可领 +100」的假邀请**。新增**不过期**的
   `lingxi-claim-blocked.json`（`identity -> {at, code}`），过期后改说
   「今日签到多半领不到（这个号 MM-DD 被上游拒过）」。刻意说「多半」而非永久断言：
   上游哪天放行，一次成功领取就 `clearClaimBlocked` 清掉。
4. **删掉空头承诺**：不再写「请在灵犀客户端/网页任务中心手动领」「做完可再领」——
   v9 已实测客户端身份头（`lingxi_claw`/`pc_web`/`365wps-lingxi-client` 等 9 组）同样 403。
   被拒号统一说「这个号的奖励已领过一轮，上游拒绝再发 · 别再点」。
5. **已知领不到的号不再每 10 分钟弹一次浏览器**。只在**首次**被拒时开一次页面供用户自己确认。
   关键：`blockedBefore` 必须在 `checkin` 开头、任何 `noteClaimDenied` **之前**取，
   否则首次被拒也被当「早就知道」，v12「任务没领到就开浏览器」会失效（自查中实际踩到并修好）。

验证：`probe-wps-v19-mock.mjs` **14/14 PASS**；v17 mock 三处断言旧文案已按新契约改写并**加强**
（新增 6c：被拒号不得再承诺「明天签到可再领」）；v6–v18 回归 FAIL=0；
宿主重载后 14 个号真实面板核对：`仍有多窗临时积分的号=0`，非首选号已无「测试模型」噪音。

## 本地补丁 v17 — 2026-12-11 06:03（面板按实际领没领到说话，不照抄上游过期状态）

用户报：「我有很多账号新手任务都做了，上面还显示没做可领取」。核实属实，根因两处：

1. **上游 `tasks` 列表会长期把早已领过的一次性任务标成 `claimable`**。
   实测 uid 1934535685：`try_expert_mode` / `use_lingxi_client` 一直 `claimable`，
   但领取端点持续 `403 PermissionDenied / 403000001`（该号 11 月已领过整轮）。
   面板照抄上游 → 一直显示「可领任务 2 个」，用户反复点却永远领不到。
   现在新增**永久台账** `lingxi-task-done.json`（`identity -> task_key[]`，**不设过期**，
   跨进程落盘、按 mtime 增量重读）。一次性任务不会重置，所以永久有效；
   `daily_check_in` 天天重置，不进台账（仍走 6h 备忘）。
   面板改为「上游仍列 N 项可领，实测早已领过（403），已忽略」。
2. **耗尽账号被建议去做早就做完的任务**。原文案固定「点『立即签到』或完成新手任务可再领」，
   而多数账号一次性任务全 `claimed`。现在按实际剩余动作说话：
   还有可领 → 指名几项；还有 `incomplete` → 指名哪几个 task_key；
   全领完 → 「新手任务已全部领完，今日签到也已领 · 明天签到可再领 +100」。

顺带修掉同族的两个真缺陷：

3. **签到被 403 拒后直接 `return`，一次性任务再也没机会处理**。
   于是「签到被拒但确实有可领新手任务」永远领不到，过期条目也永远得不到实测确认。
   现在记下失败文案后继续走一次性任务（`claimOnly`：只领不花——这种号连对话都发不出去，
   再去做群聊/专家模式任务只会白烧智点），最后合并上报。
4. **每轮补额度都对早已领过的任务白撞一次 403**。`tryRecoverCredits` 与
   `completeOneTimeTasks`（含动作后重领、`needManual` 判定）全部跳过台账里的 key，
   少打无效请求，也不给账号加无效请求画像。

验证：`node --check` 0；v6/v7 ALL PASS、v8 5/5、v11 6/6、v12 8/8、v13 10/10、v14 7/7、
v15 6/6、v16 5/5+3/3+4/4、**v17 新增 12/12**；真账号流式 6/6；宿主重载后 14 号面板逐一核对。
快照 `index.mjs.bak-v17`，sha256 `5A67919F4FC82B1E440F36802828F38FCE42F2BB7EED8C3C190EEEC2CBC25DCE`（244,209 字节）。

注：`probe-wps-v72-mock.mjs` ③ 与 `probe-wps-v73-mock.mjs` ① 各有 1 项失败，
是 v16 引入「受限号每 10 分钟主动复检」之前的旧断言（要求永不触碰受限号）。
已把这两套脚本指到 `index.mjs.bak-v16` 复跑，失败项与现状**完全一致**，确认非 v17 回归。

## 本地补丁 v16 — 2026-12-10 22:38（状态清除真正落盘 + 受限号定期复检）

自查发现三个同族缺陷，都会让用户看到「明明能用/明明领到了，插件却说不能用」：

1. **删除永远落不了盘**。`saveRiskState()` / `saveClaimDenials()` 会把磁盘上仍有效的条目
   并回来（v9 加这是为了不让一次 CLI 运行抹掉别进程记的号）。但内存里 `delete` 之后，
   磁盘条目因为「内存没有」又被写回去 —— 清除操作等于没做。
   现在用 `riskCleared` / `claimDeniedCleared` 显式记住「是本进程主动清的」，合并时跳过。
2. **新进程里内存是空的，`delete` 返回 false**。`noteSuccess` / `cachedBalance` /
   `noteCreditsChanged` / 签到成功分支都在没有 `load*()` 的情况下删标记，
   于是 CLI、探测脚本、以及任何刚启动的进程都清不掉磁盘上的旧标记。现在删除前先 load。
3. **受限号死锁**。`isRisky` 只等 TTL（默认 3 小时）。调度一直跳过它 → 永远等不到
   「成功对话」来清标记 → 上游即使早就放行，这个号也白白闲置几小时。
   现在：账上不是 0 的受限号，每 `MAGPIE_LINGXI_RISK_RECHECK_MS`（默认 600000 = 10 分钟）
   放行一次真实请求做复检；成功 → `noteSuccess` 清标记并落盘；仍被拒 → 重新计时。
   设 0 关闭复检，退回只等 TTL。面板文案同步改为「每 10 分钟自动复检一次，上游放行即刻恢复」。

另外：签到真被受理时，把 `daily_check_in` 这条从「领取被拒」里摘掉（其余任务保留）；
一次性任务真领到时清掉整条拒绝记录。原来只在本次返回里忽略，磁盘记录还挂 6 小时。

诊断钩子：`MAGPIE_LINGXI_DEBUG_RISK=1` 打印 `noteSuccess` 的 id / 是否命中 / 状态文件路径。

验证：`node --check` 0；离线 v6/v7 ALL PASS、v8 5/5、v11 6/6、v12 8/8、v13 10/10、v14 7/7、
v15 6/6、**v16 新增 5/5 + 3/3 + 4/4**；真账号流式 6/6；宿主 off/on 后 14 号面板逐一核对。
快照 `index.mjs.bak-v16`，sha256 `3AA754A1DB6CD6E11BBF69247B1F7369C98E259DC56E71C1E9E4EBCD627E3AC3`（237,619 字节）。

**更正 v15 期间的一条口头结论**：当时说「uid 1934535685 的账号级限制已解除、12 个模型全 200」
是错的 —— 那次矩阵脚本的 uid 参数被占位符替换成了另一个账号，测的不是它。
22:25 与 22:38 两次按「磁盘限制标记」选号复测，该号 hy4-flash / qwen3.8_flash /
deepseek-v4.1-flash / kimi-k3 仍全部 403 PermissionDenied。受限结论维持不变。

## 本地补丁 v15 — 2026-12-10 21:05（流内错误帧：换号 + 保住已生成正文）

修两个真问题，都在「上游 HTTP 200 之后才在 SSE 里回错误」这条路径上：

1. **流内额度/风控错误不换号**。建 run 与 HTTP 阶段的额度/风控错误早就会换号（v7/v7.3），
   但上游先回 200、随后在流里回 `PermissionDenied / 智点额度已用完～` 时，
   原来只发一个 error 帧就结束，明明有别的账号有额度也不换。
   现在：**只要还没吐出任何正文**，就整轮换一个还有额度的账号，把它的流直接接进来
   （`LingxiTranslator.emittedBody` 标记 + `fail()` 改 async + `streamSwitching` 防重入）。
   已经吐过正文则不换 —— 发出去的内容撤不回，换了会让客户端看到两份答案。
2. **正文与错误帧同批到达时，已生成的正文被整批丢弃**。`push()` 原来自己建数组，
   中途 throw 就把这一批里已经产出的帧一起丢了，客户端只看到错误、看不到已经写出来的字。
   现在 `push(text, out)` / `finish(out)` 由调用方传数组，catch 里**先把出错前的帧吐给客户端**再报错。

验证：`node --check` 0；新增 `probe-wps-v15-stream-switch.mjs` **6/6**
（错误帧在正文前→换号 / 同批到达→保正文不换号 / 正文先到错误后到→保正文不换号 /
只有空正文帧→仍换号 / 正常流回归 / `NO_AUTOSCHEDULE=1` 不换号）；
回归 v6、v7 ALL PASS，v8 5/5、v11 6/6、v12 8/8、v13 10/10、v14 7/7；
真账号流式 `probe-live-agent-stream.mjs` **6/6**（tool_calls 拼装、tool 闭环、多轮、usage 尾帧均正常）；
宿主 off/on 后 14 号面板逐一核对正常。快照 `index.mjs.bak-v15`
（sha256 `46638E780AC1B4C007CFE7747B062C5EEC2864929F6837A42AEDEC18E4C3FF57`，232,995 字节）。

测试方法教训：这套场景**必须每场一个独立子进程**。`markRisk`/`markExhausted`/`balanceCache`
都是进程内按 identity 记的，而 `pickUsableCookie` 会顺带探测并缓存兄弟号余额；
同进程连跑会让后一场在入口就被前置换号，根本走不到流式分支（前两版都因此假阳性/假阴性）。
另外发起号余额必须 > 0，否则 v7 的入口前置换号会先接管。

## 验证补充 — 2026-12-10 20:35（生产路径真账号实测，无代码改动）

补齐此前只有 mock 的路径，全部真账号跑通：

- `probe-live-agent.mjs` **6/6**：system+user / 多轮历史记住上下文 / tools 透传拿到 tool_calls /
  tool 结果回传闭环 / max_tokens+temperature / Responses `input`+`instructions`。
- `probe-live-agent-stream.mjs` **6/6**：流式 tool_calls 分片拼装（`finish=tool_calls`）/
  arguments 可解析 / 流式 tool 闭环 / 流式多轮+system /
  `max_tokens=16` 空 content 确认是 `finish=length` 上游截断（非插件丢内容）/ 流式 usage 尾帧。
- `probe-live-switch.mjs` **4/4**：余额 0 的号发起 → **真换号拿到 200**；
  扣费落在兄弟号（1494→1493），发起号仍 0；**被上游限制的号未被选中**（v11 跳过在真实链路生效）；
  `NO_AUTOSCHEDULE=1` 正确返回 429。

未覆盖（如实记录）：多模态图片、流式中途耗尽换号、cowork_web 完整对话、到期账本真实落账。

## 本地补丁 v14 — 2026-12-10（真 bug：数组形态 content 被上游回 400「参数错误」）

- **首次真账号端到端验证时抓到的真 bug**。`agent-runtime/chat/completions` 只接受
  **字符串** `content`；而 Responses API 形态的 `content: [{type:"text",text:"…"}]`
  经 `responsesMessage()`(:921) 转换后**保留数组形态**，上游直接回
  `400 {"code":"InvalidArgument","message":"参数错误"}`。
  控制变量实测（`probe-content-shape.mjs`，同账号/同模型/同 messages 路径，只改 content 形态）：
  **字符串 → 200，数组 → 400**。
- 修法：`buildAgentBody()`(:1972) 前新增 `flattenTextContent(messages)` ——
  **纯文本数组拍平成字符串**；含 `image_url` 等非文本部件的数组**保持原样**（不动多模态行为）。
  修复后同一实验 **A=200 B=200**。
- 影响面：任何走 Responses 形态 `input` 的调用方（含多段文本拼接）以前必然 400；
  宿主常规 OpenAI 形态 `messages` + 字符串 content 不受影响，所以此前没暴露。
- **补上测试盲区**：六套 mock 一直用 `body.input`，从未断言过上游 payload 形状。
  新增 `probe-wps-v14-payload.mjs` **7/7**：上游确实收到请求 / messages 非空 /
  用户原文完整送达 / model 正确 / stream=true / **Responses 数组 content 被拍平** /
  **含图片数组保持原样**。
- 真账号端到端（两个账号各跑非流式 + 流式）：`hy4-flash` 全部 200，
  真实回答「收到」，`usage` 帧齐全，`finish_reason=stop`，两次共花 2 智点。
- 验证：`node --check` 0；v6/v7 ALL PASS、v8 5/5、v11 6/6、v12 8/8、v13 10/10、**v14 7/7**；
  宿主重载 ✓。快照 `index.mjs.bak-v14`。

## 本地补丁 v13 — 2026-12-10（到期作废单独记账；调度先花快过期的；开页冷却落盘；状态目录可隔离）

- **新增到期账本**（`lingxi-credits.json`）：`noteCreditSnapshot()` 每次 `usage()` 比对上一次的
  批次快照，**只有「批次消失 且 `expire_time <= now`」才记一条「到期作废」**；
  提前消失（= 被用光）不记。事件按 `at:amount` 去重、每号最多 24 条、保留 7 天。
  面板新增 aside 窗**「到期作废」**：`近 48 小时有 345 智点到期作废（最近 12-10 17:42 · 345）·
  赠送批次 31 天有效期，不是被用掉`。以前用户只能看到余额变小，分不清是花掉了还是过期了。
- **调度改为「先花快过期的」**：`pickUsableCookie()` 排序键从「余额最大」改为
  **在途条数 → 72 小时内到期的优先 → 急的比最早到期时间 / 不急的比余额**。
  到期提示读落盘快照，不额外打上游。以前余额最大的号往往是最晚到期的，
  结果快过期的批次一直躺着蒸发。
- **修 v10 遗留**：`openTaskCenter()` 的 10 分钟冷却只在内存，宿主进程重启就失效 → 反复弹窗。
  现在落盘 `lingxi-autoopen.json`，跨进程/重启有效。
- **v13.1 自查修一个自己引入的污染**：离线 mock 会把假账号写进**真实**
  `~/.config/magpie/lingxi-*.json`（实测跑一遍回归就多出 2 个假身份）。
  新增 `STATE_DIR`（`MAGPIE_LINGXI_STATE_DIR` 可覆盖），
  `lingxi-claim-denied/autoopen/credits/risk` 四个状态文件统一走它；
  六套 mock 全部注入临时目录。凭据文件与宿主 logins 不受影响。
- `_internal` 新增导出：`noteCreditSnapshot / creditExpireEvents / creditExpiryHint /
  pickUsableCookie / openTaskCenter / setBalanceCache / setRiskUntil / clearLeases`（便于离线验证）。
- 验证：`node --check` 0；v6/v7 ALL PASS、v8 5/5、v11 6/6、v12 8/8、**v13 新增 10/10**；
  宿主重载后 14 个账号面板逐一核对。快照 `index.mjs.bak-v13`。
- **同轮更正 v12 审计的错误结论**：11 个号归零**不是「集中到期」**，而是当天 03:00–14:59
  重度使用耗尽（981 次请求、约 16 智点/次，与 usage.jsonl 逐号 token 数吻合）；
  批次 `effect_time` 逐日分散，到期不可能集中。真到期只发生在有钱号身上（17:42 那条 345）。

## 本地补丁 v12 — 2026-12-10（已签到但任务没领 → 照样开浏览器；离线模型目录跟上上游）

- **修用户报的 bug**：以前只有「每日签到被 403 拒」才会 `openTaskCenter()`。
  如果今天**已经签到**、但一次性任务积分没领到（被拒 / 还是 incomplete），
  `completeOneTimeTasks()` 只在 message 里写一句「请手动领」，**永远不跳转页面**。
  现在 `completeOneTimeTasks()` 返回 `needManual` + `manualKeys`，
  `checkin()` 据此照样开默认浏览器，文案点名具体任务：
  「还有任务奖励没领到（try_expert_mode/use_lingxi_client），已用你的默认浏览器打开灵犀页面…」。
- **配套修一个自己引入的假阳性**：任务列表是**领取前**拉的，领取成功后列表里仍写着 `claimable`，
  会把刚领到的任务又报成「没领到」。加 `settled` 集合（领取请求成功的 key，含上游幂等「已领过」）
  从 `manualKeys` 里排除。mock ④ 专门盯这个。
- **离线模型目录跟上上游**（`DEFAULT_MODELS`）：正常路径本来就是实时拉
  `/api/aioffice/v1/sessions/plans`（`fetchModelPlans`），但兜底快照过期了。
  按 2026-12-10 实测 `data.models`（14 个，两域一致）刷新：
  删 `minimax_m3`（上游已回 400 InvalidArgument）、`qwen3.8_max`、`deepseek-v4-flash-0731`；
  补 `qwen4_max` 0.65x / `GLM-5.4` 0.75x / `minimax_m4` 0.32x / `kimi-k3.1-pro` 1.10x /
  `hy4` 0.40x / `hy4-flash` 0.04x。
- **借鉴来源（不重复造梯子）**：`loonghfut/magpie-wps-lingxi` 的 `fetchLiveModels()`
  用的就是 `GET /api/aioffice/v1/sessions/plans` → `data.plans[] / data.models[]`
  （`key/name/multiplier/max_context_tokens/support_multimodal/reasoning_efforts`）。
  已核对 `Johorion/magpie-wps-lingxi`（2026-12-08）：其 `DEFAULT_MODELS` 同样过期，
  且**没有**任务领取失败后开浏览器的逻辑 —— 这两点本地补丁领先上游。
  上游 CHANGELOG 的 #29/#30（任务领取 403 不标记登录过期、cowork_web 权限错误保留）本地已具备。
- **验证**：`node --check` exit 0；v6/v7 ALL PASS、v8 5/5、v11 6/6、
  新增 `probe-wps-v12-mock.mjs` **8/8 PASS**（含「已签到+任务被拒→引导」「全部已领→不打扰」
  「incomplete→引导」「领到了→不再引导」「兜底目录不含 minimax_m3」）。
  真账号 `test-v10-autoopen.mjs` 复跑：浏览器真的弹出。
- **快照**：`index.mjs.bak-v12`，sha256 `3F593AC0C21DCE0F49A3647A803BB520A3F2706D0A1C77A22F4ED576FC6FF104`（221,456 B）。

## 本地补丁 v11 — 2026-12-10（「账号受限」与「额度耗尽」分开；补到额度立刻解除风控）

- **取证**：`agent-runtime/chat/completions` 对两种完全不同的情况都只回
  `403 {"code":"PermissionDenied","message":"无权限"}`。用 `cowork_web` 平面（`_internal.coworkWebChat`）
  才能拿到精确码：
  - 余额 0 的号 → `402 CreditInsufficient / 403433039 /「智点额度已用完～」`＝**真耗尽**
  - uid 1928132639（余额 2,600）→ `403 PermissionDenied / 403000001 /「无权限」`＝**账号级受限**
    （与它 `tasks/{key}/claim` 被拒的 v7code 完全相同）
  逐项否证过的其它解释：AI 协议未同意（`account.wps.cn/api/user/agreement/accepted` 实测
  `accepted_ids:[126,125]`，已同意）、模型 id 过期（新旧 8 个 id 全 403）、域名（14 次请求全改写
  kdocs.cn 仍 403）、客户端身份（`MAGPIE_LINGXI_NO_KSO=1` 与 desktop 1.5.0/2.0.0、web 1.3.31 全 403）。
- **修的真 bug（这就是「账号老是限流、补了钱也用不上」）**：
  1. `markRisk()` 以前把余额 0 的号也按风控压 `RISK_REST_S = 3 小时`。签到刚补到额度，
     `isRisky()` 仍跳过它 ⇒ 表现为「领到了智点却还是不能用」。现在
     `if (peekBalance(cookie) === 0) { markExhausted(cookie); return }`。
  2. `noteCreditsChanged()` 只清 `exhaustedUntil`/`pendingGrantUntil`，**不清 `riskUntil`**。
     现在补到额度同时 `riskUntil.delete(id)` 并落盘。
  3. `cachedBalance()` 读到 0 时清掉残留风控标记（自愈今天早些时候误标并落盘的 10 个号）。
- **受限状态落盘**：`RISK_STATE_FILE = ~/.config/magpie/lingxi-risk.json`，
  `loadRiskState()` / `saveRiskState()`（写前先并入磁盘旧记录，避免一个进程抹掉另一个进程的号）/
  `riskRemainingMin()`；`markRisk` 写盘、`isRisky` 先 load ⇒ 面板进程与对话进程看到同一份状态。
- **面板如实说话**（`usage()`）：新增「账号状态」窗
  「上游限制中 · 2,600 智点仍在但暂时不能用（约 N 分钟后自动重试）· 不是额度问题」，
  主窗追加「· 上游限制中」；**仅当余额 > 0 才标注受限**（余额 0 时「已耗尽」就是全部事实）。
  新增「测试模型」窗：读 `~/.config/magpie/logins.json` 里 `first === true` 的 uid
  （`firstAccountUid()`，30s 缓存），首选号耗尽时提示「请把有智点的号设为首选」，
  有钱但非首选时提示「『测试模型』不会用本号」——解释了「面板测试 4 个模型全 429，
  但明明有个号还有 2,600」。
- **验证**：`node --check` exit 0；`probe-wps-v6-mock.mjs` / `probe-wps-v7-mock.mjs` ALL PASS，
  `probe-wps-v8-mock.mjs` 5/5，新增 `probe-wps-v11-mock.mjs` **6/6 PASS**；
  宿主 `plugin off/on` 后 `quota wps-lingxi --json` 实测：11 个 0 余额号只显示「0 智点 · 已耗尽」，
  受限号显示「2,600 / 2,600 智点 · 上游限制中」+ 账号状态窗。
- **快照**：`index.mjs.bak-v11`，sha256 `19952AE330E16626D6A339DEFBB4E15D8BB1F0D6E3F3245ACF7EE2A64DDEDFEC`（219,116 B）。
- **未解决（上游侧，插件无能为力）**：uid 1928132639 有 2,600 智点但被上游禁止使用；
  其余 11 号是真没钱。当前全网没有可用容量，只能等签到补额或换号。

## 本地补丁 v10 — 2026-12-10（签到被拒 → 半自动：自动用默认浏览器打开灵犀页面）

- **动机**：自动领取遇到 403 时，光提示「请去客户端手动领」还得用户自己找入口。现在直接代打开。
- **实现**（`index.mjs:1276` 起）：新增 `openTaskCenter(cookie, base)` —— `cmd /c start <base>/`
  （win32）/ `open` / `xdg-open`，`detached + stdio:"ignore" + windowsHide`，
  按 identity 冷却 `TASK_CENTER_OPEN_COOLDOWN_MS = 10 分钟`；`MAGPIE_LINGXI_NO_AUTOOPEN=1` 关闭。
  `checkin()` 的 403 分支调用它，文案改为
  「签到被上游拒绝（403 无权限 / 40301），多半是这个号的新手/签到奖励已领过一轮；已用你的默认浏览器打开灵犀页面，请在页面上手动点「立即签到」看看能否领到」。
- **为什么用默认浏览器而不是插件内置调试 Chromium**：调试端口 + 新 profile 会带
  `navigator.webdriver` 和新设备指纹，等于给一个余额 2,945、正在被真实消耗的号增加风控暴露面。
  默认浏览器用的是用户日常指纹与已有登录态，**新增风险为零**。
- **顺带更正 v8 注释**：`checkin()` 里那句「403 是上游把首次真实发放挡在客户端侧」已在 v9 被推翻
  （其余 11 个号同一端点今天都领成功），代码注释与文案同步改为「账号级资格判定，多半已领过一轮」。
- **验证**：`node --check` exit 0；`D:\DSH工作区\codar-recon\test-v10-autoopen.mjs` 实跑 →
  `{"outcome":"failed","message":"…已用你的默认浏览器打开灵犀页面…"}`，浏览器确实弹出（PASS）；
  宿主 `plugin off/on` 热重载 ✓。
- 快照：v10 态 `index.mjs` sha256 `F1727B95669148F6FEC50B54778D37C2117446A81DB8BFE28ECDF694D2A51A60`
  （214,199 字节），已另存 `index.mjs.bak-v10`。
- **注意**：打开页面后能不能领，由上游说了算——本审计判断该号已领过这轮奖励，手动点大概率同样被拒；
  但成本为零，值得一试。

## 本地补丁 v9 — 2026-12-10（「领取被拒」跨进程可见；并更正 v8 的结论）

- **更正 v8**：v8 写的「首次真实发放被上游挡在客户端侧」**是错的**。v9 全量实测 12 个账号：
  其余 **11 个账号今天都由纯 HTTP `tasks/{key}/claim` 首次领成功**（宿主 `plugin-checkin.json`
  03:39/06:26/07:10 的 claimed 记录 + 余额批次 `effect_time` 对得上）。所以端点本身没问题，
  **403 是账号级判定，不是技术拦截**。
- **为什么只有这一个号被拒**：uid 1928132639（面板名 WPS_1794217287）是全网唯一
  「余额 > 0 且仍有未领任务」的号（2,945/3,400；其余 11 号余额全 0、任务全 claimed）。
  它的 `bonus_credits` 批次 `effect_time` 连续覆盖 **2026-11-09 → 11-25**（800 + 100×6 + 200×10…），
  说明同一套新手/签到奖励**它在 11 月已经领过一整轮**；`daily_check_in.extra.consecutive_days`
  已归 0（别的号 1–8）。⇒ 任务中心现在显示的 `claimable` 是**重复/失效条目**，上游按资格拒付。
- **再排除掉「缺客户端身份头」**：补测 9 组（`X-Client-Type: lingxi_claw` / `pc_web` /
  `365wps-lingxi-client` / `X-Cc-Agent-Type` / 小写头 / body 带 `client_type`+`open_position` …），
  两域名，全部 `403 PermissionDenied`，余额 2,945 不变（`probe-claim-clienttype.mjs`）。
- **从灵犀自己的 JS 里挖出真实端点**（`probe-lingxi-paths.mjs`，只读下载 5.1MB bundle）：
  `/api/public/v1/credits/extra_grant/{form,claim}`、`/api/public/v1/privileges/{new_user_trial,monthly}`、
  `/api/user/agreement`、`/query/api/v1/list_privilege_consumed_flow` 等；
  逐一对两个域名试 GET/POST 全 `404 NotFount（40402）`（`probe-extra-grant.mjs`、`probe-grant-bases.mjs`）
  ⇒ 这些是客户端网关路径，**没有可 substitute 的第二条领取通道**；顺带确认
  `/api/public/v1/credits/consume_setting` 返回 `{"source":"personal"}`。
- **v9 修的真 bug（显示层）**：v8 把 403 记在内存 `claimDeniedAt`，但宿主面板跑在**另一个进程**，
  于是面板继续显示「今日未签到，可领 +100 · 可领任务 2 个 · 点『立即签到』领取」——
  一个点了必然失败的邀请。现在 memo 落盘
  `~/.config/magpie/lingxi-claim-denied.json`（`{ identity: { at, keys, code } }`，6 小时 TTL），
  `claimDeniedInfo()` 先 `loadClaimDenials()`，`noteClaimDenied()` 写盘且**先并入磁盘旧记录**
  （否则一次 mock/CLI 运行会抹掉别的进程记下的账号）。
- **验证**：`node --check` exit 0；离线 mock v6/v7/v8 三套回归 ALL PASS；
  写入 memo 后宿主 `plugin off/on` 热重载，`quota wps-lingxi --json` 对 WPS_1794217287 显示
  「今日未签到，可领 +100 · 可领任务 2 个 · 自动领取被拒（403 无权限） · 需在灵犀客户端/网页任务中心手动领」，
  并如实列出到期阶梯（345 智点 12-10 到期、100/天 12-11…12-16、200/天 12-17…12-25）。
- 最终态 `index.mjs` sha256 `F751AAC609AEA8BC5001AEC4986C9832505FF7625685059FA873A5F52B24C4A7`（212,538 字节）；
  回滚 = 复制 `index.mjs.bak-v8pre`（`2A1DA2C0…`）覆盖后 `plugin off/on`。

## 本地补丁 v8 — 2026-12-10（领取被上游 403 拒绝不再静默吞掉）

- **实测上游行为**（uid 1928132639，面板名 WPS_1794217287，余额 2,945）：
  `POST /api/public/v1/tasks/{key}/claim` 对**真正待领**的任务（`daily_check_in` /
  `try_expert_mode` / `use_lingxi_client`）一律返回
  `403 {"hint":"无权限","msg":"服务异常，请稍后重试或联系客服（40301）","result":"PermissionDenied","v7code":403000001}`。
  两个域名（lingxi.wps.cn / lingxi.kdocs.cn）+ 8 种请求头变体（Origin、X-Cc-* 三件套、
  X-Requested-With、裸 cookie、x-kso-* 独立头、body 带 task_key）全部相同。
- **对照实验**：对「早已领过」的 4 个账号打同一端点返回 `HTTP 200`，但只是幂等回放
  （`total_claimed_credits` 是累计值，领完余额仍为 0，不会二次发钱）⇒ 200 不代表
  纯 HTTP 能领到额度，**首次真实发放被上游挡在客户端侧**。
- **原来的缺陷**：`tryRecoverCredits` 与 `completeOneTimeTasks` 的领取异常是 `catch {}`
  静默吞掉的，所以面板永远只显示「智点已耗尽 · 点立即签到或完成新手任务可再领」，
  用户反复点也拿不到额度，且不知道原因。
- **v8 改动**：新增 `CLAIM_DENIAL_TTL_MS`(6h) / `claimDeniedAt` Map / `noteClaimDenied()` /
  `claimDeniedInfo()`；`tryRecoverCredits` 两处 `catch {}`、`completeOneTimeTasks` 一处
  `catch {}` 改为记录被拒任务与原因，并在 10 分钟补领冷却期内也保持可见；
  `checkin()` 对 403 直接如实返回失败（不再走通用「签到异常」）；
  `quotaResponse` / `quotaFrameSync` 的耗尽文案改为「自动领取被上游挡在客户端侧…」；
  `usage()` 的「每日签到」窗在已知被拒时显示「自动领取被拒（403 无权限） · 需在灵犀
  客户端/网页任务中心手动领」，「额度补充」窗同步改文案。
- 验证：`probe-wps-v8-mock.mjs` 5/5 PASS（checkin 如实失败、签到窗/额度补充窗带出被拒、
  对话 429 文案带出被拒、被拒后不伪造 credit）；v6/v7 离线 mock 回归 ALL PASS；
  `node --check` 通过；宿主热重载后额度面板三窗渲染正常。

## 本地补丁 v7.5 — 2026-12-10（全零 usage 不算真用量，v7.4 守卫补严）

- **抓真实上游帧后发现 v7.4 的守卫不够严**：上游**每一帧都带 `usage` 对象**，开头几帧是
  全零（`prompt_tokens:0, completion_tokens:0`）。`normalizeUsage` 对全零/空对象也返回
  truthy 的结果，于是 `this.usage` 从第一帧起就为真——v7.4 用「有没有 usage 对象」判断
  是否立刻收尾，恰好在它要解决的场景里失效：finish 帧不带真用量时仍会提前收尾，
  尾帧的真用量照样丢。
- v7.5 增加 `usageReal` 标记，**只认「真的有 token 数」的用量**（prompt 或 completion > 0）；
  `pendingClose` 与收尾判定都改用它。全程只有全零用量的轮次（如审核拦截）仍如实报 0 并正常收尾。
- 反证：新增场景⑤b（早期全零帧 + finish 无真用量 + 尾帧真用量）在 v7.4 下 `FAILS=1`
  （报 0），v7.5 下取回 100/20；场景⑤c 验证零用量轮次不被误判。
- 真实抓帧同时确认：`finish` 帧携带真用量，且上游在 finish 后 **0–1ms 内关流**
  ⇒ `pendingClose` 等待路径不存在挂住风险。

## 本地补丁 v7.4 — 2026-12-10（流式尾帧用量不再丢失）

- **`finish_reason` 帧不带用量时，别急着发 `[DONE]`**：`LingxiTranslator` 原来一看到
  `finish_reason` 就立刻收尾（finish 帧 + usage 帧 + `[DONE]`）并置 `finished=true`，
  之后到达的帧一律丢弃。若上游把 `usage` 放在紧随其后的**单独一帧**里，这一轮的
  token 统计就整条丢掉（宿主 `usage.jsonl` 记成 in=0/out=0）。
  v7.4 增加 `pendingClose` 状态：finish 帧照发，但**只有在用量已到手时**才立刻收尾；
  用量还没到就继续读流，收到用量即刻补 usage + `[DONE]`，流结束时由 `finish()` 兜底。
  等待期间只认用量、不再接正文，不会在 finish 之后吐出多余 delta。
- **正常路径零影响**：上游把用量放在 finish 帧里时（实测就是这种），行为与首包/尾包
  延迟完全不变。真实回归 3 流式 + 1 非流式全 200，宿主 4/4 条 in/out 非零。
- 本轮同时离线复核了此前未覆盖的三大表面，**均未发现缺陷**：Responses API 翻译
  （`normalizeResponsesRequest` / `responsesInputToMessages`，47 断言）、提示词工具回退
  （`toolsToPrompt` / `parseToolCalls` / `toolCallsToText`，含 schema 校验与多轮 ID 配对）、
  续期与凭据解析（`refresh` 的 401→expired、403/5xx→抛出交宿主退避，31 断言）。
- 澄清两处**不是缺陷**的既有行为：①`provider test` 的 in=0/out=0 是宿主健康检查路径
  本来就不记用量（历史 249 条成功记录 249 条全为 0）；②`/v1/responses` 由宿主网关自己
  双向转换，插件主路径收到的是已转好的 chat body，无需再归一。

## 本地补丁 v7.3 — 2026-12-10（补齐 v7.1/v7.2 遗留的两处调度漏洞）

- **首选账号被风控时也换号**：原来只有「智点耗尽」会触发自动调度，账号本身被上游
  `403 PermissionDenied` 风控时，即使别的账号有额度也一直报 429。v7.3 在三处补上换号：
  ①入口——本账号处于风控休整期内直接换号，不再白打一次必被拒的上游请求；
  ②建 run / 发消息循环里捕获非额度文案的 `PermissionDenied`；③非流式错误分支。
  仍然只换一次（`switched` 标志），不会递归撞墙。
- **并发请求摊到多个账号**：原来 `pickUsableCookie()` 永远返回余额最大的那个账号，
  宿主并发 4 时 4 条请求全压同一个账号（群聚效应），既加剧风控也让别的额度闲置。
  改为「先比在途条数，再比余额」：新增租约计数 `siblingLeaseUntil` +
  `leaseCount()/takeLease()`，租约 `SIBLING_LEASE_MS`（默认 20s，
  `MAGPIE_LINGXI_LEASE_MS` 可调，下限 1s）自动过期，不依赖请求生命周期回调。
- **验证**：`probe-wps-v73-mock.mjs` 4 场景 ALL PASS（走**真实 loader**）——
  ①首选被风控 → 200 且对话走有额度兄弟账号；②风控且无可用兄弟 → 如实 429
  `PermissionDenied` / `Retry-After: 10800`；③风控休整期内首选上游调用次数 **0**；
  ④4 条并发全部 200 且分布 **2+2**。
  反证：摘掉 v7.3 改动的等效 v7.2 副本 → ①429 PermissionDenied、③白打 1 次、④全压 1 个账号。
  v7.2 / v7 / v6 mock 三套仍 ALL PASS；`node --check` exit 0。
- **端到端实证**：网关钉住 0 智点账号 `X-Magpie-Account: wps-1925302058` 发 **4 条并发**
  → 全部 **200 "OK"**，智点分别扣在两个有额度账号上（1495→1493、1490→1488，**2+2**），
  0 智点账号余额不变。热重载后 `provider test wps-lingxi qwen4_max` ✓ chat 1779ms。
- **换号不丢对话内容**（实测）：`buildAgentBody()` 的 payload 带完整 `messages`
  （system / user / assistant 全在），换号只丢上游 session 连续性，不丢对话历史。
- 最终态 sha256 `258C895E252C6074323E8DE62AC9928E3E9C48D93200752B3E47DFC1D582C5D6`、203562 字节。
  验证通过的快照另存 `index.mjs.bak-v73ok`。

## 本地补丁 v7.2 — 2026-12-10（全面漏洞修复，基于 v7.1）

- **余额查询超时**：`balanceTotal()` 原来是裸 `fetch`，且在换号热路径上被逐账号调用，
  上游挂住会把整条对话无限期卡死。新增 `AbortSignal.timeout(BALANCE_TIMEOUT_MS)`（默认 8s，
  `MAGPIE_LINGXI_BALANCE_TIMEOUT_MS` 可调，下限 1s）；`claimTask()` 同样补 20s 超时。
- **余额读不到不再白建 run**：原地重试判据由 `cachedBalance(cookie) !== 0` 改为 `> 0`。
  智点按 run 计费，读不到余额（null）时原判据会当成「余额仍在」再建一个 run，纯浪费。
- **非额度错误不再被掩盖**：v7.1 把备用账号的**所有**错误都改判成 429 额度不足，
  会把 400 参数错误、上游 5xx 一并吞掉。v7.2 只对 `PermissionDenied` 改判，其余原样上报。
- **凭据文件读失败不缓存空列表**：`siblingCookies()` 原来 catch 后照样刷新 5s 缓存，
  宿主半写一次 JSON 就把自动调度关掉 5 秒。改为只有成功读取（或文件确实不存在）才写缓存。
- **不再拿 `access` 兜底当 Cookie**：那是 JWT，发出去只换来一次无效请求。
- **验证**：`probe-wps-v72-mock.mjs` 6 场景 ALL PASS（走**真实 loader**，验证错误归因）；
  v7 mock 4 场景、v6 mock 5 场景仍 ALL PASS；`node --check` exit 0；热重载后
  `provider test wps-lingxi qwen4_max` ✓ chat 1684ms。
- **端到端实证**：网关 `X-Magpie-Account: wps-1925302058`（0 智点账号）钉住发对话 → **200 "OK"**，
  智点扣在有额度的兄弟账号上（1,498 → 1,495，3 次请求），0 智点账号余额不变。
- **反证**（证明用例真能区分修复前后）：摘掉 v7.1/v7.2 护栏的等效 v7 副本 →
  ① 上报 `PermissionDenied` + `Retry-After: 10800`（首选账号被误休整 3 小时）、
  ③ 向已风控账号连发 3 次请求；v7.1 副本 → ② 400 被掩盖成 429、⑤ 空列表缓存 5s、
  ⑥ 建 2 个 run、④ 余额挂起 >240s 不返回。
- 文件 sha256 `3546FB4C1A66828B1E3A6BCF0313D9E7D2C55968F0467B4CF6DB49A1F4951E26`、201285 字节。
  回滚点 `index.mjs.bak-v71pre`（v7.1 态 `436B13E1…`）。

## 本地补丁 v7.1 — 2026-12-10（v7 漏洞复核修复）

- **备用账号被风控不再误休整首选账号**：loader 的 `errorResponse` 闭包绑定的是**首选账号**，
  备用账号抛 `PermissionDenied` 时会被记到首选账号头上、误休整 3 小时。改为记在备用账号上
  （`markRisk`），对首选账号按额度不足上报。
- 被风控的账号记 `riskUntil`，休整期内不参与调度；已判耗尽（非入账窗口）的兄弟账号跳过。
- 兄弟账号按 identity 去重；余额改为并行读取（原来 6 个账号串行查询拖慢首包）。

## 本地补丁 v7 — 2026-12-10（自动调度，基于 v6.2）

- **账号没额度时自动换号**：宿主把「首选账号」固定交给插件（测试模型、面板用量都是如此），
  首选账号智点耗尽时面板会一直报 429。v7 新增 `siblingCookies()` / `pickUsableCookie()`：
  只读宿主的 `~/.config/magpie/plugin-auth.json` 里同供应商（`wps-lingxi` / `wps-lingxi#<uid>`）的
  cookie，取余额最大且 > 0 的那个账号接手本次请求（raccoon 插件同样直接读这份文件做多账号重试）。
- **四个换号点**（都带 `switched` 标志，只换一次，不会循环）：① 已判耗尽的账号在前置拦截里补不到额度时；
  ② 缓存余额已知为 0 时（先只领不花补一次，补不到才换）；③ 建 run / 发消息被上游判额度错误时；
  ④ 非流式读取响应体阶段被判额度错误时（流式中途无法重试）。
- **不会白扣**：只读兄弟账号余额；缓存里记着「没额度」的账号最多每 5 秒强制重读一次，
  避免 30 秒余额缓存把刚补到额度的账号挡在调度之外；被换下的账号不建 run、不扣智点。
- **开关**：`MAGPIE_LINGXI_NO_AUTOSCHEDULE=1` 关闭自动调度（退回 v6.2 行为）；
  `MAGPIE_LINGXI_AUTH_STORE` 可指定凭据文件路径（测试用）。
- **验证**：`probe-wps-v7-mock.mjs` 4 场景 ALL PASS（上游拒后换号 / 已判耗尽后下一轮直接换号 /
  无可用兄弟账号仍如实 429 且不循环 / 开关可关）；`probe-wps-v7-live.mjs` 实连 ALL PASS
  （用 0 智点账号发起对话 → 自动换到 1499 智点账号 → 200 且回复正常，用尽账号余额不变）；
  v6 mock 5 场景仍 ALL PASS；`node --check` exit 0；热重载后宿主面板正常。
  文件 sha256 `0C49A12DD7AD434785C0F44005242AEE30287DBE77620A7EAD7BB687272E393F`。

## 本地补丁 v6.2 — 2026-12-10（二次复核追加，基于 v6.1）

- **入账窗口不再被余额缓存绕过**：`quotaResponse` / `quotaFrameSync` / loader `insufficient_quota`
  三处的 pending 短路原先都要求「缓存余额读得到且 ≤ 0」；刚领取成功时 `noteCreditsChanged` 会清
  `balanceCache`、后台补读（3s/9s/13s）还没落地，`peekBalance` 返回 null ⇒ 短路被跳过、落到 5 分钟
  临时限额。v6.2 把三处都改成 `isPendingGrant(cookie) && (balance === null || balance <= 0)` 并前置。

## 本地补丁 v6.1 — 2026-12-10（深度复核追加，基于 v6）

- **修复「刚签到就被休整 3 分钟」**：深度复核发现，签到/任务奖励入账中（实测约 10 秒）若立刻发对话，
  `agentChat` 前置拦截 → `tryRecoverCredits`（此时已无可领）→ 余额仍 0 → `quotaResponse` →
  `markExhausted` 180s，把刚补到的额度白休整 3 分钟。新增 `pendingGrantUntil` Map + `isPendingGrant()`：
  `noteCreditsChanged(holdSeconds > 0)` 记下待入账窗口（至少 45s），四个出口（`quotaResponse` /
  `quotaFrameSync` / `agentChat` 前置拦截 / loader `insufficient_quota`）在窗口内统一回
  `temporary_cap` 20s「签到/任务奖励入账中（约 10 秒）」；余额一旦读到 > 0 立即解除窗口。
- 顺带修正一处过期注释（耗尽休整「默认 15 分钟」→「v6 默认 3 分钟」）。
- 验证：`probe-wps-v6-mock.mjs` 新增第 5 场景（pending 窗口对话拦截，断言 429 + `temporary_cap` +
  `Retry-After: 20` + **零花费调用**），5 场景 ALL PASS；实连 7 账号 ALL PASS；`node --check` exit 0；
  热重载后宿主面板三窗正常。文件 sha256 `CA87A99E21387415DFAE34307DC52E9B60E00EB48261222934D2741CAF036AF2`。

## 本地补丁 v6 — 2026-12-10（基于 0.3.9 + 本地 v5）

- **签到结果如实化**：不再用 `today_reward` 凭空伪造到账金额。上游受理后先短等 1.5s 再读余额：
  实测有增量 → `已签到 +N 智点`；仍读不到增量 → `签到已受理（+N 智点，约 10 秒后入账；当前余额 X）`
  （实测批次 `effect_time` 比领取晚 10-12 秒，立刻读余额必然是 0，旧逻辑因此把「已受理」误判成没领到）。
- **已签到但余额为 0 不再谎报**：返回「今日签到已领，但账户智点为 0（奖励可能已用完或未到账）」。
- **领取成功立刻恢复账号可用**：新增 `noteCreditsChanged()`，清余额缓存 + 清「已耗尽」标记并在
  3s/9s/13s 后台强制重读；未入账时只短按住 15 秒，不再被旧缓存/旧休整卡住十几分钟。
- **补到额度不再被二次判死**：`quotaResponse` / `quotaFrameSync` / `agentChat` 前置拦截 / loader
  四个出口在补领成功后改回 `temporary_cap` 短休整（20s/60s），冷却期内才按真耗尽 180s 休整。
- **耗尽休整 900s → 180s**（`MAGPIE_LINGXI_EXHAUSTED_REST_S`，下限 60）。
- **做任务不再白烧智点**：`completeOneTimeTasks` 增加两道护栏——余额 < 20 智点不发起对话；
  上次尝试没有把任何 `incomplete` 任务翻转时 6 小时内不再重试（`claimable` 任务照领不误）。
- **额度面板新增「每日签到」窗**：今日已签到/未签到 + 奖励、连续天数、可领任务数；已签到但余额 0 时如实标注。
- **日期改用北京时区**：`getTodayString()` 固定 UTC+8，不再依赖本机时区（`claimDate` 领取日期更稳）。

## 本地补丁 v5 — 2026-12-10（基于 0.3.9 + 本地 v4）

- 额度错误按**真实余额**分流，不再一律当成「上游临时限额、1-2 小时自愈」：
  余额 0 → `insufficient_quota`（429 + `resets_at` 15 分钟），并先只领不花地补额度
  （每日签到 + 上游已 `claimable` 的一次性任务）；余额仍在/未知 → `temporary_cap`
  短休整 5 分钟后自动重试。建 run 与发消息两个阶段的额度错误都覆盖。
- 额度错误在余额仍在时**原地换新 run 重试一次**，不再直接休整 1 小时。
- 已确认耗尽的账号在 `agentChat` 前置拦截，不再为它建 session/run；成功一次即清除标记。
- 修复复用 run 的追问被上游 `409 ResourceConflict` 拒绝：命中 409 或 stale run 时丢弃
  缓存 run 重建，多轮对话不再报错（实测同 run 不可复用，计费按 run 计，默认不派生会话键；
  `MAGPIE_LINGXI_RUN_REUSE=1|2` 仅作实验开关）。
- `usage()` 余额为 0 时如实显示 `used=100`、「0 智点 · 已耗尽」，并加「额度补充」提示窗，
  不再显示误导性的「0 智点 · 剩余 100%」。
- 流式路径额度错误改用 `quotaFrameSync`（按缓存余额分流），成功完成时刷新余额缓存。
- 可调环境变量：`MAGPIE_LINGXI_EXHAUSTED_REST_S`(900)、`MAGPIE_LINGXI_TEMP_REST_S`(300)、
  `MAGPIE_LINGXI_RUN_REUSE`(0)、`MAGPIE_LINGXI_QUOTA_REST_S`/`MAGPIE_LINGXI_RISK_REST_S`(v4 保留)。

## 0.3.9 — 2026-12-04

- 修复 #29：任务列表及领取接口的权限拒绝不再标记登录过期，保留 PermissionDenied、40301 和上游错误文本。
- 修复 #30：cowork_web WebSocket 权限错误保留 PermissionDenied；非流式返回 403，已开始的流式响应输出错误帧且不追加成功结束标记。
- 明确未尝试回退与实际回退失败的诊断区别，并记录 #29–#32 的可用性反馈及待确认项。
- 新增任务中心错误分类及 WebSocket 权限拒绝回归，覆盖不重放和不重新取凭据。

## 0.3.8 — 2026-11-26

- 修复 Issue #27：Cookie 登录不再参与后台 keepalive；刷新时严格校验账号资料，失效凭据明确标记为 expired，暂时性故障交由宿主退避。
- 刷新成功后推进本地 360 天校验租期，避免过期时间保持在过去导致重复续期和认证文件写入。
- 补充缺失 Cookie、401/403、200 `UserUnauthorized`、暂时性 503 的刷新回归测试。
- 补充 cowork_web WebSocket 在完成事件前断开的流式与非流式回归测试。

## 0.3.7 — 2026-11-21

- cowork_web 工具文本协议改为显式 opt-in，默认继续将带工具的 `PermissionDenied` 原样返回，避免把未验证的提示词模拟当作原生能力。
- 只将本次请求声明的工具名转换为 OpenAI `tool_calls`；校验 JSON 对象参数的基本类型、必需字段、枚举和额外字段约束，无效标记保留为普通文本。
- 工具模式的流式回答先缓冲再解析，避免泄漏 `<tool_call>` 标记；工具结果文本保留 `tool_call_id` 与工具名。
- 补充默认拒绝、实验模式解析、`tool_choice`、流式输出、参数边界和两轮工具结果往返回归测试。
- 实验文本协议尚未经过真实 WPS 上游端到端验证，需设置 `MAGPIE_LINGXI_EXPERIMENTAL_TOOL_CALLS=1` 才能启用。

## 0.3.6 — 2026-11-20

- 修复 Issue #21 的会话串线风险：有稳定 `thread_id` 时按账号、模型、客户端、模式和会话分别缓存；没有稳定会话 ID 时不复用 run，避免不同对话共用上游上下文。
- 兼容 Codex Responses 请求：转换 `input` / `input_text`、图片、函数调用与结果、函数工具、`instructions`、`reasoning.effort` 和 `max_output_tokens`；未知输入类型明确返回 400，不再静默发送空 `messages`。
- 对明确的 HTTP 403 `PermissionDenied` 尝试 `cowork_web` 回退，支持纯文本和流式响应；工具调用及多模态请求保留 403 并说明回退能力限制。
- 403 只失效当前被拒绝的 run，不清空其他会话；补充 WebSocket Cookie 握手、会话隔离、Responses 转换和回退行为测试。
- 新增 `ws` 运行依赖；未验证上游在所有账号、请求阶段都支持 `cowork_web`，需 Issue #22 报告者用 0.3.6 复测。

## 0.3.5 — 2026-11-16

- 修复 Issue #17：总智点窗口报告最早到期时间和该到期批次的实际余额，保留顶层 `until` 供展示。
- 15 天内到期的临时积分按到期时间分别展示，作为 aside 信息避免与总额度重复参与路由。
- 新增多批次、同一到期时点合并及路由金额准确性的回归测试。

## 0.3.4 — 2026-11-02

- 修复 Issue #9：模型目录只读取 `data.models`，不再把 `data.plans` 的模式作为聊天模型。
- 兜底列表移除 `auto`、`plan_pro`、`plan_max`，同时清理旧配置中的这三个条目。
- 聊天入口对这些 ID（含供应商前缀）返回 `404 model_not_found`，不创建会话或 run，也不静默替换模型。
- 新增模型目录、故障兜底、配置迁移和聊天路由的离线回归测试。
- 未确认模式是否应走另一条接口；本次不实现模式替代通路。

## 0.3.3 — 2026-11-01

- 修复 Issue #7：已识别的 `AuditFailed` 审核拦截返回 HTTP 400 和 `audit_blocked`，不再误判为模型不存在。
- 审核拦截停止插件内部的换域、过期会话重建及请求重放；其他错误处理保持原有行为。
- 覆盖 HTTP 200 错误体及 SSE 错误；流式响应已返回 200 时输出 `audit_blocked` 错误帧，不追加成功完成标记。
- 新增 48 项回归测试；本地全套 116 通过、2 项真实上游测试未提供凭据而跳过。
- 边界：真实审核状态码、其他审核文案及 magpie 宿主的账号轮换行为仍需验证。

## 0.3.1 — 2026-10-31

- 与 0.3.0 代码完全相同，只是 npm 补发：0.3.0 那次 `npm publish` 的包体没上传成功
  （registry 有元数据、tarball 404），而 0.3.0 这个版本号已经占住、granular token 又不允许
  `unpublish`，只能发一个 0.3.1 覆盖 `latest`。**请装 0.3.1，别装 0.3.0。**

## 0.3.0 — 2026-10-31

- **改用桌面端通路作为新基线**：代码取自 baijiu666/magpie-wps-lingxi 0.4.11，其中已合入
  PR #3（agent-runtime 平面 + Cookie 归一化）、#4（variants 形状）、#8（粘贴 Cookie 登录）、
  #7 与 #5（任务中心一次性任务）。0.1.x–0.2.x 的网页端实现保留在 git 历史与 `v0.2.3` 标签里。
- **新增客户端侧提示词预算**（0.4.11 没有）：上游按 token 限量、超了只回 `400 AI服务异常` 且不说原因。
  现在发请求前按字节裁剪 —— 单条超 `MAGPIE_LINGXI_MAX_MESSAGE_KB`（默认 48KB）掐头去尾；
  仍超则从最老的一端整条丢（保留 system、保持 tool_calls 与结果成对），并插一行
  `[历史已压缩…]` 标记；总预算 `MAGPIE_LINGXI_MAX_PROMPT_KB`（默认 320KB）。
  触发时在 stderr 打一行日志，不静默。
- 新增 `tests/budget.test.mjs`（5 条）；回归 68 通过 + 2 条真上游跳过。

## 0.4.11 — 2026-10-31

- **修 token 统计虚高（会话面板 TPS 两万多 tok/s）**：上游的 `total_tokens` 不是本轮
  用量，而是**当前上下文大小** —— 实测一条 `cached 42240 + prompt 1097 + completion 226
  = 43563` 完全对上。插件原样透传后，客户端把每轮的「上下文大小」累加，70 步的会话
  显示 13.8M tokens（实际仅 471K 输入 + 187K 输出），TPS 被算成 21074 tok/s。
  现在按 magpie 其它插件的约定自己算：`total_tokens = prompt_tokens + completion_tokens`，
  两轮实测 `128 = 37+91`、`249 = 42+207`，不再随会话增长。
- 新增 1 条回归断言；测试 63 通过（真上游 2 条在有 cookie 时跑）。

## 0.4.10 — 2026-10-31

- **CI 增加真上游集成测试**（`tests/live.test.mjs` + workflow 里的 `live` job）。
  单测全打桩，桩永远比真上游宽容 —— 历史上「工具 schema 被上游拒」就是这么漏的。
  现在每次 push、每个同仓库 PR、以及每天定时跑两条真请求：
  ① 把 anyOf/oneOf/$ref/allOf/not/const/type 数组全塞进一个工具 schema，断言不出现
  错误帧且收到 `finish_reason`；② 断言工具调用能完整回来、参数是合法 JSON。
  本地没有 `WPS_LINGXI_COOKIE` 时自动跳过（`skipped 2`），CI 由仓库 secret 注入，
  fork PR 拿不到 secret 也只会跳过。
- 测试 62 通过 + 2 条真上游（有 cookie 时）。

## 0.4.9 — 2026-10-31

- **schema 压平：多分支时保留信息量最大的那一支**。`anyOf: [string, object]` 这类
  真联合以前固定取第一个非 null 分支，会退化成只能传字符串、丢掉对象字段名；
  现在按 object > array > 标量排序取，同档位保持原顺序（新增 3 条断言）。
  注意 `report_view` 里的 `anyOf` 都是 `[真类型, null]`，行为不变。
- **修 CI 红**：`cookie-login.test.mjs` 里「一个域名挂住」的桩只挂了一个悬着的
  promise，而 `AbortSignal.timeout()` 的定时器是 unref 的 —— 事件循环提前清空，
  Linux 上整条测试被判 `cancelledByParent`（Windows 本地有别的句柄撑着，看不出来）。
  桩里加一个 ref 的 keep-alive 定时器，abort 时清掉。
- 测试 62 条全绿。

## 0.4.8 — 2026-10-31

- **修 0.4.7 引入的误判**：共用一份超时预算后，若 `wps.cn` 挂满 20s，`kdocs.cn`
  会被直接跳过，只在 kdocs 站有效的 Cookie 就被判「无效」。改成**两个域名并发**
  校验（`Promise.all`）：总耗时仍是一份预算，但两边都会真试到，取 `wps.cn` 优先。
  新增测试覆盖「wps.cn 挂住 + kdocs 有效」这条路径。
- **`probeBase` 收敛到 `verifyCookie`**：旧实现只认 `response.ok`，会把
  `200 + UserUnauthorized` 当成功，且与 `verifyCookie` 是同一件事的两套判据；
  现在直接复用（客户端导入、浏览器登录两处调用行为一致，且多了超时保护）。
- 测试 61 条全绿。

## 0.4.7 — 2026-10-31

- **`verifyCookie` 的总超时改成两个域名共用一份**：原来是每个域名各等 20s，
  粘错 Cookie 时最坏 40s 才报错；现在共用 20s 预算，第二个域名没预算就跳过，
  跳过原因也写进 `tried` 给用户看（新增一条测试覆盖）。
- **测试去掉硬编码下标**：`cookie-login.test.mjs` 原来断言 `methods.length === 3`
  且直接取 `methods[2]`，再加登录路就会误报；改成按 label 查找（仍校验兜底项排在最后）。
- 测试 60 条全绿。

## 0.4.6 — 2026-10-31

- **粘贴 Cookie 登录（第三条登录路，PR #8 by 411304344）**：`auth.methods` 末尾新增
  「粘贴 Cookie 登录（wps_sid）」，补上浏览器登录、客户端导入都走不通的场景（没装客户端、
  浏览器不支持调试端口、别人的机器上临时用）。输入框只做本地格式校验；`authorize()`
  立刻返回，网络校验放 `callback()`（避免与 magpie 互锁）；校验走
  `GET /api/public/v1/account/profile`，只认 200 且不是 `UserUnauthorized`，
  `wps.cn` 不通自动回落 `kdocs.cn`，失败信息带上两个域名各自的 HTTP 结果。
  凭据仍只保留 `wps_sid` + `uid`，与另两条路识别成同一个账号。
- 测试 59 条全绿（新增 9 条）。

## 0.4.5 — 2026-10-31

- **工具 schema 压平（修 `AIError：AI服务异常`）**：上游 agent-runtime 的 schema
  转换器只认朴素 JSON Schema，实测逐条验证——工具参数里出现 `anyOf` / `oneOf` /
  `allOf` / `not` / `const` / `$ref`，或 `type` 写成数组，整条对话必挂：
  前六者回 `AIError：AI服务异常`（HTTP 200 + 错误帧，<1s），`type` 数组回
  400 `InvalidArgument`。ZCode 的 MCP 工具（documents/pdf 的 `report_view` 等）
  就带 `anyOf`，所以任何模型（ds4.1f、kimi…）在 ZCode 里都必失败，而脚本直连
  不开工具却能通——这正是「ds4.1f 也报这个错」的根因。
  插件现在发送前压平工具 schema：组合关键字取首个非 null 分支 / 合并，`const`
  转 `enum`，`$ref` 从 `$defs` 解析（递归安全），`type` 数组取单值，缺 `type`
  的节点按 properties/items/enum 补出可用类型（上游要求每个节点都有 type）。
- 实测：8 种被拒写法 + 真实 `report_view` schema 全部 200；新增 12 条单测，
  全套 50 条全绿。

## 0.4.4 — 2026-10-31

- **网关等待耐心（patience=240）**：慢思考模型（kimi-k3.1-pro 等）对大提示词的
  首字延迟可超 110s，magpie 默认 60s 会把"上游失联"判成 502 并重试到尽
  （实测 10 次/37 秒失败）。插件现于 config 钩子声明 `patience: 240`
  （magpie 的 PatienceLongest），用户零配置；显式设置过 `patience` 的不被覆盖。
- 复测提示：若 magpie 里已装旧版本，升级后需重载插件使 config 钩子生效。
- 测试 38 条全绿（新增 patience 两断言）。

## 0.4.3 — 2026-10-31

- **macOS 客户端导入**（移植 PR #6，shadyrispy 真机验证）：目录判据放宽为
  「像 Electron profile」，Cookie 库收集覆盖 `Partitions/<n>/Cookies`（mac 无
  Network/ 子目录），mac 的 Chromium 不启用 OSCrypt、Cookie 明文直接读，
  仅 Windows/有 Local State 时才走 DPAPI+AES-GCM；错误区分「没找到目录」
  与「目录在但没登录」。新增 5 条 mac 导入测试（36 条全绿）。
- 合并 PR #7（MYCF711）：README 登录一节补「旧账号卡片名不会自迁移」说明
  （迁移在 `auth.refresh`，magpie 仅在 `expires` 前 5 分钟调用）。

## 0.4.2 — 2026-10-31

- 文档全面更新到最终状态：README 特性/对齐清单/脚本说明、TESTER-GUIDE 三级自测、
  ONE-TIME-TASKS 顶部加最终结论（三任务全自动 + 根因链），移除全部过时的
  「纯协议尝试 / 服务端门控 / 不会假装修好」表述。

## 0.4.1 — 2026-10-31

- 文档：补计费判定实测结论（扣费取决于会话 `client_type=lingxi_claw`，与 HTTP/WS 通道无关，
  来自 issue #5 第三轮四入口对照实验）；群任务定性更新。
- 社区验证汇总：issue #2（MYCF711 独立复跑两任务翻转）、#5（三轮：未命中→两任务翻转→三任务闭环）、
  #3（refresh 迁移触发时机分析，旧账号建议删后用「导入本机客户端」重登）。

## 0.4.0 — 2026-10-31

**三个一次性任务全部自动化完成（群聊任务攻破）**：

- 抓包定位群聊 400 的真实根因：服务端要求会话先在 **WS completions 通道**
  收到一次 `user.input`（网页端建群前的固定动作），空会话直接建群必 400。
- 插件群聊任务改为完整复刻网页端流程：建 `cowork_web` 会话 →
  WSS `completions/ws` 发 `user.input`（`expect_model: plan_pro`）→
  等 `run.end` → `POST channels` 建群 → 解散。
- 真账号实测建群成功（channel 771556124918503 创建+解散）。
- 至此三个一次性任务（专家模式 200 / 群聊 400 / 使用客户端 800）全部可由插件自动完成。
- 测试 31 条全绿（群流程断言：cowork_web 会话、WS user.input、建群/解散）。

## 0.3.17 — 2026-10-31

- 合并测试者 PR #4（`--from-magpie` 取凭据、会话完成态字段修正、`--session` 采 400、完整错误体）。
- **任务翻转实测通过**：未领账号复跑确认 `try_expert_mode` + `use_lingxi_client`
  双双翻转并自动领取 +1000（0.3.15 的 `execution_status` 生命周期是真根因修复）。
- `try_group_chat` 定性：建群 API 受服务端按账号门控（任务领取后通道关闭），
  插件侧不可修，README/FAQ 已注明。
- issue #2/#3/#5 已关闭（附验证数据总结）。

## 0.3.16 — 2026-10-31

- 任务对话规模对齐真实使用：max_tokens 提到 4096、提问改为正常两三句的表述。
  背景：干净账号实测信号对话"完成但扣费 0"，而真实客户端一句"你好"扣 1 智点 ——
  上游按用量整数扣智点，回答太短可能凑不出 1 智点、不产生计费记录。
  请测试者用 v0.3.16 复跑 L2（方法见 TESTER-GUIDE）。

## 0.3.15 — 2026-10-31

**找到任务不翻转的根因并补齐生命周期**（真实内核抓包，本地日志反代接管 `runtime_api.base_url`）：

- 真实内核的会话生命周期：run 创建后 `PUT /sessions/{id}/execution_status`
  上报 `running`（`run_token=group_id`，租约 90s），对话完成再上报 `completed`。
  **完成状态是客户端自己上报的** —— 纯 HTTP 对话从不调它，会话永远到不了 completed，
  这同时解释了建群 400 与会话列表状态卡住。
- 插件任务对话已挂上完整生命周期（running → 对话 → completed），
  真账号实测：会话状态成功到达 `finished`。
- 建群 400 最终定性：与请求体无关（9 组变体 + 真实客户端历史会话全部 400）；
  客户端里建群入口在任务领取后**消失**，服务端按账号关闭通道。
  结论：群聊任务的 API 通道受服务端门控，插件侧无解；任务翻转移需服务端判定信号，
  纯 HTTP 会话已与真实客户端逐字段等价，仍不翻转的判定维度在网关计费侧
  （仅真实内核直连网关时产生）。
- 测试 31 条全绿。

## 0.3.14 — 2026-10-31

- 修复 CI：`.github/workflows/regression.yml` 里残留着 PR #5 合并时的冲突标记，
  导致 GitHub Actions 每次推送都 "No jobs were run" 并发失败邮件；
  现在改为跑 `node --test`（tests/ 下全部 31 条）。

## 0.3.13 — 2026-10-31

- 新增 `docs/TESTER-GUIDE.md`：测试者一站式指引（安装 → 三级自测 → 回报模板）。
- README 补充环境变量表（BROWSER / HOME / TEMP_DAYS / NO_KSO）。

## 0.3.12 — 2026-10-31

- 流式与任务信号全面实测（真账号）：
  - agent-runtime 流式单轮/带 system/tools/max_tokens/reasoning_effort 全部完整收流到 [DONE]；
  - **服务端会话记录逐字段对比：纯 HTTP 的会话与真实客户端会话零差异** ——
    信号层面插件已与客户端等价，任务翻转只差未领任务账号的最终验证。
- `x-kso` Cookie 注入加逃生开关 `MAGPIE_LINGXI_NO_KSO=1`（默认仍注入）。
- 内部函数导出（agentChat 等）便于联调；测试 31 条全绿。

## 0.3.11 — 2026-10-31

三任务一条龙（真账号实测到建群这一步）：

- **一次对话吃两任务**：`client_type=lingxi_claw` + `session_mode/current_mode=expert`
  的 cowork 对话同时命中「使用灵犀客户端」和「完整体验专家模式」；
  cowork 失败时专家任务退到 aigc 平面兜底。
- **建群直接复用这次对话的会话**（不再先扫历史）：失败则轮询会话状态 30s 再试，
  最后才扫历史会话。轮询字段修正为 session_list 的 `status:"finished"`
  （详情接口只有数字 `session_status`，之前参照 PR #5 的 `execution_status` 已不存在）。
- 真账号全链路实测：对话 ✓ → 建群 400。
  建群 400 与会话状态无关（真实客户端的历史会话同样 400），
  当前主假设：`try_group_chat` 已 claimed 的账号被服务端关闭建群通道
  （渲染层即有 `groupChatEnabled` 门控），需未领任务账号验证。
- 会话状态字段修正：`session_list` 直接返回 `status:"finished"`，不再逐个查详情。

## 0.3.10 — 2026-10-31

真账号实测修正（两条信号链现已端到端跑通）：

- **修正 client_type 语义**：`client_type` 只能取白名单值（`lingxi_claw` / `pc_web` / …）。
  0.3.9 把网关 Product-Name `365wps-lingxi-client` 当 client_type 发会话，
  上游直接 AuditFailed。服务端自己把 `lingxi_claw` 映射成 365wps-lingxi-client。
- **对话文案不能用裸词**：`"hi"` 在 cowork 平面会被风控拒（AuditFailed），改用真实句子。
- **模型从账号目录动态挑**（跳过 plan_pro/plan_max/auto），不再写死。
- 实测：aigc 专家对话 ✓、cowork 客户端对话 ✓（x-kso Cookie 全程在发）。
- `tests/test_signals.mjs`：对当前账号实测两条信号链的脚本。

## 0.3.9 — 2026-10-31

继续死磕纯协议的任务完成（不引入 app-server）：

- **Cookie 客户端化**：所有 `*.wps.cn` 请求的 Cookie 追加 `x-kso-app-name=win-lingxi-desktop`、
  `x-kso-app-version`、`x-kso-device-id`（照抄客户端 main 进程的注入行为；
  需 plussvr RSA 的 device-signature 暂不带）。
- **专家任务改走网页端同款 aigc 平面**：`POST /api/aigc/v3/assistant/sessions` 带
  `session_mode:"expert"` → `…/completions` 带 `with_expert:true`（渲染层原样复刻；
  之前只在 cowork 平面带 session_mode，可能根本不是服务端看的信号）。
- 客户端任务保持 cowork 三处 `client_type`；对话模型改用账号必有的 `plan_pro`，
  `max_tokens` 提到 256（真实完成一轮，产生计费信号）。
- 失败可观察：签到 message 会带上每个任务对话失败的具体原因。
- 真实账号冒烟通过（已领完的任务走 done 路径不受影响）。

## 0.3.8 — 2026-10-31

- 修 #2：专家任务的 `credits/runs` 现在带 `agent_input.current_mode=expert`
  （之前写死 `"agent"`，与注释不符）；客户端任务的 run 体也带
  `client_type=365wps-lingxi-client`。测试锁住 run 体。
- 修 #3：新增 `auth.refresh` 钩子做账号迁移 —— 0.3.7 之前建的旧账号
  （accountId 是固定串「WPS 灵犀账户」）会在下次刷新时改成 `wps-<uid>`
  并补上 `metadata.uid/name`；额度面板的账号名优先显示昵称
  （`GET /api/public/v1/account/profile`，1 小时缓存）。
  没有手机号可拿（上游不回），`accountId` 保持 `wps-<uid>` 作稳定键。
- 31 条测试全绿。

## 0.3.7 — 2026-10-31

- 审计修复：
  - `findBrowser()` 不再每次调用都跑最多 60 次 `reg query`：常见路径优先，全 miss 才查注册表。
  - 一次性任务重拉后只领取 `type=one_time`，不再可能重复领每日签到。
  - Cookie 归一保留 `copilot_server_branch`，`X-Cc-Region`（灰度路由）不再永远为空。
  - `usage.until` 过滤已过期批次；修复 `nowMs` 的 TDZ（额度查询会直接报错）。
- 新增测试：浏览器发现、任务标志、积分边界（共 30 条，`node --test` 全绿）。
- 新增 `docs/ONE-TIME-TASKS.md`：交给有未完成任务账号的同学验证「专家/群聊/客户端」三个任务。

## 0.3.6 — 2026-10-31

- 「导入本机灵犀客户端账号」从 api 类型改成 oauth（`opened: true`）：
  api 方法在 magpie 里天然带一个 key 输入框（就是那个 `enter the key`），
  改成 oauth 后点一下直接读客户端登录态，不再出现任何输入框。
- 自动检测客户端目录（WPS 灵犀 / Lingxi / lingxi / lingxi-desktop），
  失败才提示 `MAGPIE_LINGXI_HOME`。

## 0.3.5 — 2026-10-31

- 浏览器发现按 magicrew 插件的实测列表重写（修 issue #1）：补上 360 极速浏览器 X
  （`360ChromeX.exe`）、360 安全浏览器（真实文件名是 `360se.exe`）、QQ/搜狗/Brave/
  Vivaldi/Opera/2345/猎豹/傲游/UC/夸克，以及 Edge 的两种落盘名；路径优先、注册表兜底。
- 一次性任务「专家模式 / 使用客户端」改为纯协议尝试：分别带
  `session_mode=expert` 与 `client_type=365wps-lingxi-client`（含请求头）各跑一次
  最小对话，然后重拉任务；**是否完成由服务端判定**，插件只如实回报状态，不伪造。
- 新增测试锁住这两条标志确实发出去了。

## 0.3.4 — 2026-10-31

- 模型面板对齐 magpie 的字段约定：`name` 只放模型名，倍率改用数字 `rate`
  （不再拼成 `DeepSeek V4.1 Flash [～0.12x]` 这种脏名字；倍率胶囊由宿主渲染）。
- 修复上游倍率使用全角波浪号 `～0.12x` 导致解析失败、部分模型没有倍率的问题。
- 透传 `max_new_tokens` 作为模型的输出上限（Kimi 1M、MiniMax 524K 等按上游给的值）。
- 额度面板新增「临时积分」窗口：15 天内到期的赠送批次单独列出，
  显示余额与到期日（判据与 jet 插件一致；`MAGPIE_LINGXI_TEMP_DAYS` 可调整天数）。

## 0.3.3 — 2026-10-31

- 「导入本机灵犀客户端账号」不再让用户填目录：点一下自动扫描
  `%APPDATA%\WPS 灵犀`、`Lingxi`、`lingxi`、`lingxi-desktop` 等候选目录，找到已登录的
  Cookie 库就直接导入；确实找不到时才提示可用 `MAGPIE_LINGXI_HOME` 指定。
- 修复注册表查询的转义错误（`\${tail}` 不插值），360/QQ/搜狗等浏览器现在能被发现；
  `reg` 的“找不到项”不再刷屏。

## 0.3.2 — 2026-10-31

- 登录重做：去掉本地 HTML 授权向导与 Cookie 粘贴框，点登录直接打开 WPS 登录页，
  登录成功后用 CDP 自行读取会话，用户不需要复制任何东西。
- 浏览器发现扩展：除 Chrome/Edge 外支持 Brave / Vivaldi / Chromium / 360极速 / 360安全 /
  QQ / 搜狗，并支持 `MAGPIE_LINGXI_BROWSER` 指定路径（修 issue #1：360 下找不到浏览器）。
- 新增「导入本机灵犀客户端账号」：读客户端 `Partitions/*/Network/Cookies`，
  DPAPI 解 key、AES-GCM 解值，并处理 Chromium 明文前的 32 字节 host 哈希。
- 账号仍按 `uid` 区分，导入/浏览器登录两条路都走同一套归一化。

## 0.3.1 — 2026-10-30

- 思考档位按模型下发：`variants` 从目录里的 `reasoning_efforts` 生成，不再所有模型都
  固定成 `low/high/max`；宿主选档后原样作为 `reasoning_effort` 发给 agent-runtime。
- 用量归一：`usage` 不再因 `total_tokens=0` 被丢弃；`cached_tokens` /
  `reasoning_tokens` 转成 `prompt_tokens_details` / `completion_tokens_details`。
- 每个请求带 `X-Request-Id`；建会话的 `env` 用真实设备名、临时工作目录和稳定
  device_id，不再写死 `Magpie` / `/tmp`。
- 修复：`pickGroupChatSession` 在删 app-server 时被误删，导致「体验群聊」任务在运行期
  抛 ReferenceError；已恢复并补了端到端测试（建群 → 解散 → 重拉 → 领取）。
- 修复：会话/run 的域名回落丢了 kdocs，恢复为 `lingxi.wps.cn` → `lingxi.kdocs.cn`。
- 新增 `tests/test_tasks.mjs`：只读 + 领取的任务实测脚本，打印每一步前后的 status；
  专家模式 / 使用客户端只上报 `incomplete`，不伪造完成。

## 0.3.0 — 2026-10-30

- 只保留桌面客户端通路：建会话 `POST /api/aioffice/v1/cowork/sessions` → 领 run
  `POST /api/public/v1/credits/runs` → 对话
  `POST /api/public/v1/agent-runtime/chat/completions`（SSE，原生 `messages` / `tools`）。
- 删除网页平面：不再调用 `/api/aigc/v3/...` 的 completions，也不再做 question 压平；
  `<|FunctionCallBegin|>` 正文工具桥一并移除，工具调用改由 agent-runtime 原生承担。
- 请求头对齐灵犀客户端：`X-Client-Type: lingxi_claw`、`X-Client-Lang: zh-CN`、
  `X-Cc-Agent-Type`、`X-Cc-Session-ID`、`X-Cc-Run-ID`，会话按 TTL 复用、失效自动重建一次。
- 模型目录改从 `/api/aioffice/v1/sessions/plans` 读取（失败时回退到内置模型表），
  模型的 reasoning / vision / 上下文窗口与实际可用性保持一致。
- Cookie 归一化：支持裸 `wps_sid`、`wps_sid=…`、整段 `Cookie:` 与 DevTools 复制行，
  丢弃 `kso_sid` 等无关项；账号按 uid 区分（无 uid 时按 sid 尾部），避免多账号互相覆盖。
- `variants` 改为对象（`{ low, high, max }`），修正此前数组被 magpie 读成 `"0" / "1" / "2"` 的问题。
- 保留每日签到（含一次性任务）与智点余额查询；签到、用量查询均走 `credits` 接口。
