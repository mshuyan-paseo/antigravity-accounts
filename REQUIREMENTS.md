# Antigravity 账号中心 — 原始需求档案

- 插件 ID：`antigravity-accounts`
- 最后更新：`2026-12-25`（派单 240-F2 r2 于 `13fe7ab3` 之上追加清零，新增 REQ-32：F1-r2-A 历史超限 `gateUndeliverable`/`needs-user-check` 等全部大正文无损外置到 `ledger-payloads` 受控内容寻址存储并以 `textRef` 保留全部条目语义、普通更新/事务恢复可写，不可缩减 >8 MiB 或 >64 MiB 进入可见非破坏 `capacity-quarantine` 且不自动 `corrupt-reset`；Z1-r2 `#generation` 生命周期代际处理同步 `start(); dispose()` 竞态零残留；W1 F2 用例去除默认 TEMP 必含 8.3 短名的无条件断言。此前派单 240-AA-fix / R114 终审 3 项缺陷根治，独立分支 `fix/r114-aa-audit` 基线 `2ab8645c` / v0.8.5，新增 REQ-31：F1 状态账本写入 8 MiB 真实 UTF-8 字节硬上限 + `STATE_CAPACITY_EXCEEDED`/`reason:"capacity"`、`pendingResumes`/`ingestBlockedPrompts` 软预算预留 256 KiB 反压保留原始 spool、重启无损读取与旧超限合法账本迁回 spool 恢复；F2 Windows 逐段 `lstat` 拒绝 symlink/junction/reparse + `realpath` 规范长路径 8.3 短别名等价放行且真实重解析/硬链接仍拒；Z1 `AccountProvider.start()` listen 后失败关闭 server/销毁 socket/清理本实例文件并复位 `#server=null` 支持重试。版本保持 `0.8.5`，不碰共享母版/向量/线上插件。此前派单 240-R84 r3 终审最后收口：progress 失败 recovery 的 confirmed:false 在所有 ready 结案提交内原子权威确认/删除并恰好续跑一次，REQ-30；派单 240-R84 r2 归零复审唯一残留修复引入已闭环：实例级 #pendingInterruptCarry 跨 canceled/progress 失败随第三类 recovery 原子落账，REQ-29；派单 240-R84 独立审查 8 项阻断已先红后绿修净，并同步全量测试暴露的 auto-continue/unhandled-rejection-wiring 两个既有文件：r2-4 自然结束等待、启动软切第三类对账、写失败窗口取消、maybeAutoRecover 第一类 3s 入口、生产 stateStore.dispose、reloading 保留裁剪、InterruptForDrain 取消携带续跑登记、startupCredential 提交成功后再发布，REQ-28 已入档；此前 229-1 AG 接入最终脱敏母版 70c3f6ab…/560 向量/声明式 IPv4 network 脱敏/自由文本整段 [邮箱已隐藏]/maxLength 安全截断，REQ-27 与四条已知边界已入档；229-3 单一提交入口/三类重试/启动账本策略接入随本轮提交推送；此前 228-A 阶段二，两仓基线 dev `709f0c1` / v0.8.3：阶段一 AG-1 `SwitchGuardWriter` 单调入队 ticket 修复已随本阶段提交推送 `origin dev`，不改版本号/不发版/不装插件。阶段二：仅按 `--repos agent-evolver,antigravity-accounts` 精准同步 228-M 共享母版 `shared/private-text-redaction.ts`（SHA-256 `13a1fb26…`，103810B）与 `tests/fixtures/path-redaction-vectors.json`（`a494b1f3…`，475→487 条，新增 `d228m-*` 12 条），`server/local-daemon-connection.ts` 与母版同 SHA-256 `c779a7e2…`；`npm run generate:runtime` 重建 `runtime/private-text-redaction.mjs` 与 `server/runtime-assets.generated.ts`，`embed-runtime --check` PASS；`createSanitizedSdkLogger` 默认 `pathMode:"all"` 已由新增真实端到端回归证实隐藏 `/etc`、`C:\ProgramData`、`D:\...`、`\\fileserver\...` 等非主目录绝对路径并整块遮蔽合成 PEM（含 12 字 `<32` 末行与未闭合截断态），显式 `pathMode:"home"` 与 `redactAndCapLog` 旧默认保持；`fix218a-ag-email-redaction` 计数/标题由 475 224-M 更新为 487 228-M（逐条见 REQ-25）。阶段一无 PEM/SDK 暂留项遗留。前次 224-A 阶段二，基线 dev `5eaac9c` / v0.8.3：经 `sync-gates --apply --repos agent-evolver,antigravity-accounts` 精准同步 224-M 母版（475 条向量）并 `npm run generate:runtime` 重建 `runtime/private-text-redaction.mjs` 与 `server/runtime-assets.generated.ts`（`embed-runtime --check` PASS）。AG-01 阶段二删除本地 `EMAIL_IN_TEXT`，`maskEmails` 唯一委托 `redactPrivateText(..., { redactEmails:true, emailPlaceholder:(address)=>maskEmail(address) })`，自由文本短/长/引号/转义/atext/EAI/IPv4/IPv6 字面量/混写 IDN/版本前缀域名均按回调部分打码，超长本地部 `aaa***aa@…` 与多标签总长 ≥32 域名完整保留，单标签连续 ≥32 字符按 224-M 安全契约由后续长密钥启发式输出 `[REDACTED]`（母版不改）。AG-02 同类根因收口：`#abortByUserCancel`/`#abortSoftSwitch` 统一经 `#settleCanceled` 先落盘 canceled 并复核成功/未销毁/仍为当前 canceled 事务，再 `#setGate(false)` 与续跑，补两条真实 broker 写失败回归。证据 `artifacts/self-check-204/fix-224a/stage2/`；仅提交推送 `origin dev`，版本保持 `0.8.3`。前次 224-A 阶段一：AG-02 `#settleSwitchSuccess` 改为“确认当前事务 → 持久化 ready 成功 → 再次确认账本仍是刚保存的 ready 事务 → 放开闸门 → 写成功事实 → 续跑”，保存抛错/返回 false 时闸门与已核验白名单保持原关闭态；READY-1 源码约束按新契约更新，新增真实 `RuntimeBroker`+`SwitchGuardWriter` 手动跳过与自动恢复 ENOSPC 两条写盘失败回归及既有 FAIL-1/STALE-1 闭闸断言。AG-01 仅阶段一第 1 点：`server/notifications.ts` `maskEmail` 对任意长度本地部打码（≤5 只留首字符+`***`，更长保持首 3+`***`+尾 2），引号/转义/atext/EAI 特殊本地部不再原样输出、域字面量不输出 IP、普通域名保留；结构化账号字段与自由文本分开避免部分掩码二次打码；自由文本改用共享母版唯一扫描器回调（删除本地 `EMAIL_IN_TEXT`）按派单留待母版定稿后的阶段二。仅改工作树不提交/不推送；前次 220-A 阶段二：经 `sync-gates --apply --repos antigravity-accounts` 同步 220-M 共享脱敏母版（SHA-256 `f165b1e5…`，444 条向量），`embed-runtime.mjs` 重建 `runtime/private-text-redaction.mjs` 与 `server/runtime-assets.generated.ts` 且 `--check` 通过；既有脱敏测试补 220-M 回归覆盖服务器三出口、生成 runtime 与真实 bridge（引号内含 @、域字面量、`alice@example.网站优化` 保留“优化”、`alice@example.mov` 整封、`clip@2x.mov` 原样），旧 217-M 副本先红后同步转绿；向量计数更新 444；全套门禁通过并推 `origin dev`；版本保持 `0.8.3`。前次 220-A 阶段一：AG-Z2-01-R1 回滚释放后刷新 guard；218-A：217-M 同步与 runtime 重建）
- 维护规范：遵循 `paseo-island/requirements-spec.md`；凡需求新增、修改、纠偏或退役，须在同一次改动提交中同步更新本文件及对应自动化测试绑定。

## 需求条目

### REQ-01：从 Paseo 查看本机 AGY 登录并管理多账号与额度
- 状态：`active`
- 来源：历史提交与文档还原（待用户核对）——`OVERVIEW.md` 首段、`CHANGELOG.md` v0.1.x–v0.7.x；本机回环 Antigravity Tools 后台与只读账号端点。
- 原始需求：用户能在 Paseo 账号页看到本机当前生效的 AGY 登录账号、已保存账号列表与各账号额度；账号列表/授权/额度由本机回环后台提供，账号端点只读且经令牌鉴权，任何日志与审计不出现明文邮箱或凭据。
- 验收场景与真实宿主契约：
  1. 真实本机回环后台经严格配置校验（auto_refresh/startup_refresh/warmup 关闭、allow_lan_access=false、auth_mode=strict、端口非 7897）启动；账号端点错误令牌拒绝并关闭连接，契约主版本不符拒绝。
  2. 审计行仅含 op/脱敏邮箱/result/时间；成功走 stdout、失败走 stderr；伪造 op 经白名单归一为 unknown，绝不记录令牌或明文邮箱。
  3. 移动端 Settings → Antigravity 账号入口在宿主 PageLayout（contentContainer 仅 paddingBottom、内容 View 自动高度）内渲染自动高度 View，绝不嵌套 ScrollView flex:1（Yoga 下塌陷 0px 白屏，派单 82-A L1 根治）；桌面全屏路由保留自身有界滚动；双英雄卡、刷新额度、仅周额度排序、切号确认取消/确认在真实无头浏览器中真实点击可达，离线/缓存降级横幅像素可见（G1）。
  4. 派单 100-C AG-2（新门禁 G1-12 检出的真实未脱敏出口根治）：桥接 `runtime/agy-bridge.mjs` 顶层 catch 的 `process.stderr.write` 经自包含零三方依赖 `sanitizeLogText` 漏斗——先脱敏（邮箱、Bearer、Google ya29./1// 令牌、URL 凭据、api_key/token/secret/password 键值、≥32 位长秘密串）再限长 200 字符，真实进程级注入验证 stderr 绝不出现明文敏感串且保留可行动诊断；全文件横扫无其他裸错误出口（结构化 auto-continue/open-retry 日志按构造脱敏，stdout 为 ACP/透传数据面非错误日志）。嵌入镜像 `server/runtime-assets.generated.ts` 经 `npm run generate:runtime` 同步再生成并通过 `embed --check`。
- 验证级别：`auto`
- 自动化验证：
  - `tests/account-provider.test.ts` :: `auth: wrong token is rejected with UNAUTHORIZED`
  - `tests/account-provider.test.ts` :: `listAccounts: complete contract shape and no token-like keys anywhere`
  - `tests/account-provider.test.ts` :: `audit log: op/result recorded with masked email`
  - `tests/browser/ui.test.mjs` :: `A3/L1: 移动端设置入口在忠实 PageLayout 壳体内无 flex:1 塌陷`
  - `tests/browser/ui.test.mjs` :: `A1: 桌面底栏行三态`
  - `tests/browser/ui.test.mjs` :: `A2: 账号屏真实点击`
  - `tests/browser/ui.test.mjs` :: `A2: 切号确认 Modal`
  - `tests/ui-structure/antigravity-accounts.structure.test.tsx` :: `移动端设置入口：自动高度 View 渲染双英雄卡`
  - `tests/ui-structure/antigravity-accounts.structure.test.tsx` :: `移动端屏幕：活体态顶部 ActiveHeroCard(5h) + WeeklySummaryHeroCard(全池周) 同时展示`
  - `tests/bridge-launch.test.ts` :: `AG-2: top-level catch stderr is sanitized`
  - `tests/account-provider.test.ts` :: `AG-06: refreshQuota timeout aborts the shared-read signal immediately instead of leaving waiter running`

### REQ-02：额度耗尽自动切号并安全续接原会话
- 状态：`active`
- 来源：历史提交与文档还原（待用户核对）——`OVERVIEW.md` 自动切换段、`CHANGELOG.md` v0.7.0 R10 方案 2 三梯队选号。
- 原始需求：开启自动切换后，当前账号所需模型组额度耗尽（0%）或明确限额时自动切到更充裕的备用账号，给正在运行的回合最多 5 秒自然结束后安全中止，切号核验新账号后自动续接原任务；选号按三梯队（主力健康/48h 临期收尾 → 远期健康 → 残血兜底）与周重置档→周剩余→5h 剩余顺序，静默预切永不切入残血号。
- 验收场景与真实宿主契约：
  1. 真实选举核心 `electAccount` 在 0% 触发切号、<=10% 仅预警、>10% 保持；空额度读失败（EMPTY_QUOTA）绝不锁定账号或阻断自动化：派单 207-C AG-03 起 EMPTY_QUOTA 不在同一共享读内盲目重试（一次即终态失败并记 readFailure/empty-quota、绝不写 unavailability 锁），自动化由单账号指数退避与下一轮/确认性核验继续推进；确认性核验在退避窗内被跳过时通知保持未确认，越窗或新一轮读到真实耗尽（0%）即确认通知并选号。实时选主/刷新中只有真正瞬时传输 reset/EOF 或 BUSY 保留一次 300–700ms 有界带抖动重试；429/5xx/TIMEOUT/EMPTY 立即失败并按账号退避（429/503/408/504 尊重 Retry-After），详见 REQ-17。
  2. 切号事务前向-only：写凭据前关闭失败重试不回滚原账号，耗尽落 recovery；写后部分重载失败仅重试失败会话不重写凭据。
  3. 派单 100-C AG-1（audit-98-g2 高价值优化）：选举预取采样并发 `ELECTION_CONCURRENCY` 2→5——慢时段单账号上游读 6–8s 时 5 候选一波完成（单轮 ≈ 最慢单账号时延，降幅约 60–65%），不再三波叠加 ~18–24s；250ms stagger、35s 总预算、单飞共享读、缓存回退与取消语义全部保留；波次回归以 1000ms 单读锁定「5 候选全部在 stagger 日程内启动、单波总耗时 ≈2000ms」（旧并发 2 三波 ~3000ms 红基线在案）。
- 验证级别：`auto`
- 自动化验证：
  - `tests/election.test.ts` :: `triggers switch only at 0%, warns at <= 10%, keeps above 10%`
  - `tests/auto-switch-chain.test.ts` :: `EMPTY_QUOTA never gates automation`
  - `tests/transaction.test.ts` :: `normal auto-switch interrupts running turn after 5s, persists cooldown, reloads, and resumes once`
  - `tests/election-budget.test.ts` :: `AG-1: election sampling starts all 5 candidates`
  - `tests/active-poll-guard.test.ts` :: `AG-04-1: shouldRespectReadBackoffForActivePoll——仅确诊 quota-error/快速未确认 notice/bypass 绕过退避`
  - `tests/active-poll-guard.test.ts` :: `AG-04-2: runBoundedActivePoll 有界 AbortSignal 取消慢失败并清理定时器，且区分 read backoff 跳过`
  - `tests/active-poll-guard.test.ts` :: `AG-04-3 wiring: 普通回合遵循退避，runTick 使用有界 AbortSignal 并在长轮询后刷新 sessionsCache`
  - `tests/quota-fast-fail.test.ts` :: `AG-05-1: refreshAll(scheduled) 已推入退避的账号不再入 retryQueue，消除 1.5s 空等与冗余 BACKOFF 跳过`
  - `tests/quota-fast-fail.test.ts` :: `AG-05-2: refreshAll(scheduled) ≥3 不同账号 500 触发波次级快失败降重试（≤8 次），manual 不受影响且健康账号正常更新`
  - `tests/quota-fast-fail.test.ts` :: `AG-05-3: sampleCandidatesForElection 对处于 readFailures 退避窗且有可用缓存的慢候选缩短等待上限并回退缓存`
  - `tests/quota-fast-fail.test.ts` :: `AG-05-4: sampleCandidatesForElection 健康第一梯队候选就绪后施加有界收尾宽限，不拖满总预算`

### REQ-03：切号闸门拒绝的消息持久登记并恰好一次补发
- 状态：`active`
- 来源：历史提交与文档还原（待用户核对）——`OVERVIEW.md` 闸门补发段、`CHANGELOG.md` v0.7.3 defect B/B2。
- 原始需求：切号闸门期间被拒绝的 prompt/steer 在拒绝点持久化登记（扛住插件重启），事务结算后按原顺序原样自动补发恰好一次；已被人工或其他会话重新投递的消息经时间线权威核实后不再重复补发。
- 验收场景与真实宿主契约：
  1. 闸门补发经确定性 messageId 与宿主判重（同 id 同 fingerprint 返回既有回执）保证恰好一次；两阶段 prepared→dispatched→confirm 状态机扛住崩溃。
  2. 多个并发调用方等待同一在途轮次时严格单 run 串行，绝不重叠派发（G3-02）。
- 验证级别：`auto`
- 自动化验证：
  - `tests/transaction.test.ts` :: `Rule 1: pre-write close failure retries without rolling back`
  - `tests/job-failure-recovery.test.ts` :: `G3-02: concurrent processResumes waiters never overlap rounds and dispatch a resume exactly once`

### REQ-04：状态写盘失败绝不崩溃插件，事务落可恢复态
- 状态：`active`
- 来源：用户原始指令（2026-12-20 `paseo-island/dispatch-51c-agy-rws-fix.md` §一.1 G3-01；依据 `artifacts/goal-zero/r1-audit-G3.md` G3-01 必修）。
- 原始需求：选举审计或切号事务遭遇 state.json 写盘失败（损坏/磁盘满/Windows 文件锁 EPERM）时，插件绝不因 unhandledRejection 崩溃；审计失败降级为一条脱敏警告并保留内存决策、不阻断 tick；切号 job 失败统一落可恢复态（写盘本身失败则保留内存恢复态并记脱敏 error）；所有 fire-and-forget 异步入口（runTick/pushLoop/initialized.then）带脱敏 catch 兜底；onQuotaStop 失败不再静默吞错。
- 验收场景与真实宿主契约：
  1. 真实宿主以默认 execArgv fork 插件 worker 且无 unhandledRejection 处理器，Node 默认对未处理拒绝退出进程；注入 state.update 拒绝替身并监听 process unhandledRejection，手动切号路径（无人 await job）0 次未处理拒绝、事务落 recovery、引擎可继续使用。
  2. 恢复态写盘成功则持久化；写盘仍失败则保留内存恢复态；index.server 全部 void 异步入口带 catch，审计写盘 try/catch 降级脱敏 warn。
- 验证级别：`auto`
- 自动化验证：
  - `tests/job-failure-recovery.test.ts` :: `G3-01: a state-write failure inside the switch job never escapes as unhandledRejection and falls to recovery`
  - `tests/job-failure-recovery.test.ts` :: `G3-01: when the recovery persist succeeds the recoverable transaction is durably saved`
  - `tests/unhandled-rejection-wiring.test.ts` :: `G3-01 wiring: every void runTick() entry carries a .catch`
  - `tests/unhandled-rejection-wiring.test.ts` :: `G3-01 wiring: onQuotaStop no longer silently swallows failures`
  - `tests/runtime-paths.test.ts` :: `renameAtomic win32 transient EPERM/EACCES/EBUSY retries with bounded backoff then succeeds`
  - `tests/runtime-paths.test.ts` :: `renameAtomic win32 persistent EPERM exhausts retries and rethrows the original error object`

### REQ-05：初始化失败区分永久与瞬时并有界重试
- 状态：`active`
- 来源：用户原始指令（2026-12-20 `dispatch-51c-agy-rws-fix.md` §一.3 G3-04；依据 `r1-audit-G3.md` G3-04）。
- 原始需求：不支持的平台（非 Windows/Linux）为永久 hostProblem，停止 30s tick 空转重排；瞬时初始化失败由 tick 按有界退避（5s→60s 封顶）重试恢复，重试不重复启动已成功的 broker/provider 监听。辅助只读端点（account-provider）启动失败同样属于可重试的瞬时失败：保持「不降级 launch 管理」语义（不设 hostProblem、不阻断接管），但由独立阶段标志与下次重试时间按同一有界退避自动补启动，不得吞错后永不重试（2026-12-20 派单 65-C 修订，依据 `r2-audit-G3.md` R2-G3-02）。
- 验收场景与真实宿主契约：
  1. 永久 hostProblem 时 tick finally 不再重排、wakeTick 不再唤醒；瞬时失败按 nextInitRetryAt 门控重试，成功后清 hostProblem 并重跑慢阶段。
  2. broker/provider start() 重复调用会抛错，故阶段标志跳过已成功步骤，重试只补失败部分。
  3. provider 单独启动失败时：runLaunchInit 不抛出、不设 hostProblem，launch 管理照常继续；失败按有界退避（首次失败 10s、60s 封顶、单调不降）排定下次重试，tick 到期自动补启动；成功后清重试态且绝不重复调用 start()；每次失败仅一条脱敏限长警告。
- 验证级别：`auto`
- 自动化验证：
  - `tests/launch-init-retry.test.ts` :: `G3-04: launch-init retry backoff is bounded, monotonic and caps at 60s`
  - `tests/launch-init-retry.test.ts` :: `G3-04 wiring: the tick stops re-arming for a permanent hostProblem`
  - `tests/launch-init-retry.test.ts` :: `G3-04 wiring: a transient hostProblem is retried with bounded backoff from the tick`
  - `tests/provider-start-retry.test.ts` :: `R2-G3-02: a provider start failure never throws and schedules bounded monotonic backoff capped at 60s`
  - `tests/provider-start-retry.test.ts` :: `R2-G3-02: success after failures sets the stage flag, resets the retry state, and never double-starts`
  - `tests/provider-start-retry.test.ts` :: `R2-G3-02 wiring: the tick retries a failed provider start on the independent deadline`

### REQ-06：Windows 令牌发现文件 ACL 收紧不暴露给宽 principal
- 状态：`active`
- 来源：用户原始指令（2026-12-20 `dispatch-51c-agy-rws-fix.md` §一.4 G3-05；依据 `r1-audit-G3.md` G3-05）。
- 原始需求：Windows 写令牌发现文件（account-provider.json/runtime-endpoint.json）后尽力经系统 icacls（显式参数数组、无 shell 拼接）先授予当前用户完全控制再移除继承，避免共享目录宽 principal 继承暴露令牌；失败仅记脱敏警告并回退继承 ACL，绝不阻断默认路径；PASEO_HOME 应置于用户私有目录。
- 验收场景与真实宿主契约：
  1. 真实 Windows icacls 先 /grant:r 当前用户:(F) 再 /inheritance:r（顺序保证插件不被锁出）；收紧后文件无 Everyone/Users/Authenticated Users 等宽 principal，当前用户保留访问。
  2. 注入失败 runner 时 harden 不抛错、仅一条脱敏 warn（仅 errno/code，不泄露原始 stderr）；非 Windows 为 no-op。
- 验证级别：`auto`
- 自动化验证：
  - `tests/windows-acl.test.ts` :: `G3-05: hardening grants the current user first, then strips inheritance, via explicit arg arrays`
  - `tests/windows-acl.test.ts` :: `G3-05: a hardening failure is best-effort`
  - `tests/account-provider.test.ts` :: `discovery file: contract fields, permissions, and deletion on dispose`

### REQ-07：状态订阅断线自愈
- 状态：`active`
- 来源：历史提交与文档还原（待用户核对）——`OVERVIEW.md` 订阅自愈段、`CHANGELOG.md` v0.7.11。
- 原始需求：守护进程重启或插件热升级致状态订阅 closed/error 时，按 2s/5s/10s 有界退避递增 reconnectSeq 自动重订阅，恢复 live 立即清零并停止账号屏 4 秒兜底轮询；退避耗尽后监听主机恢复 online 上升沿或应用回前台立即重连，避免永久僵死。
- 验收场景与真实宿主契约：
  1. live 订阅不携带 reconnectSeq、不 arm 重连定时器；closed/error 按表递增、上限耗尽停表；恢复 live 清零。
  2. 订阅契约 accounts.status 输入向后兼容允许可选 reconnectSeq（服务端不消费），旧客户端不受影响。
  3. UI 降级展示：断连后账号屏「暂时无法同步主机，当前展示最近缓存。」横幅与「离线」徽标在真实浏览器中像素可见，双英雄卡缓存额度不缺失，周卡片明示「离线缓存」（派单 82-A G1 补齐）。
  4. 派单 143-A AG01（audit-142-z1 必修，上轮 559b96b 引入）：服务端 `accounts.status` 订阅必须经订阅专用同步包装（`wrapPluginSubscription` / `wrapPluginContractHandler`）注册，同步原样返回返回值与幂等清理函数；不得套 async `wrapPluginHandler`。按真实 0.22.2 `subscription-handlers.js` 生命周期：同步 `result`/ack 后不出现 `subscription.closed`，首个快照与显式触发/内容变化的 keep-alive 快照持续以 `subscription.event` 送达；`release` 后信号 aborted、清理函数恰调用一次、订阅者集合清空且零迟到推送、无残留定时器；释放后重新订阅从新首帧开始、旧订阅零串扰。同步抛错经 `sanitizeRpcError` 脱敏并由宿主同步 catch 发 `error`、释放 active、不产生未处理拒绝；取消类错误保持对象身份同步透传。快照构建失败仅经日志出口报告、不误关订阅，恢复后继续送达。RPC 包装 `wrapPluginHandler` 保持 async 语义与异步拒绝脱敏不变。
- 验证级别：`auto`
- 自动化验证：
  - `tests/client-status-subscription.test.mjs` :: `live 订阅不携带 reconnectSeq、不 arm 任何重连定时器`
  - `tests/client-status-subscription.test.mjs` :: `closed 按 2s/5s/10s 有界退避递增 reconnectSeq，上限耗尽后停表`
  - `tests/client-status-subscription.test.mjs` :: `恢复 live 清零退避计数：再次断线从 2s 重新开始`
  - `tests/browser/ui.test.mjs` :: `REQ-07: 离线/缓存降级`
  - `tests/ui-structure/antigravity-accounts.structure.test.tsx` :: `移动端屏幕：缓存降级——刷新失败+断连后顶部 5h+全池周仍展示缓存额度（硬约束②）`
  - `tests/subscription-boundary-ag01.test.ts` :: `AG01: statusUpdates 经真实 0.22.2 生命周期持续送达快照，释放后停止推送`
  - `tests/subscription-boundary-ag01.test.ts` :: `AG01: 同步包装原样保留返回值与清理函数，真实宿主释放时调用清理`
  - `tests/subscription-boundary-ag01.test.ts` :: `AG01: 订阅处理器同步抛错仍脱敏并按真实宿主 catch 发 error、释放 active，不留未处理拒绝`
  - `tests/subscription-boundary-ag01.test.ts` :: `AG01: 取消类错误同步原样透传；RPC 包装保持异步与拒绝脱敏`
  - `tests/subscription-boundary-ag01.test.ts` :: `AG01: 快照构建抛错不误关订阅，失败经日志出口后继续送达恢复快照`
  - `tests/subscription-boundary-ag01.test.ts` :: `AG01: 释放后重新订阅从新首帧开始，旧订阅零串扰零重复推送`
  - `tests/subscription-boundary-ag01.test.ts` :: `AG01: in-flight 构建期间的连续触发合并为一次排队并送达最终状态（单飞不并发推送）`

### REQ-08：额度中断登记写盘失败持久兜底并恰好一次重放
- 状态：`active`
- 来源：用户原始指令（2026-12-20 `paseo-island/dispatch-65-goal-r2-fix.md` 65-C；依据 `artifacts/goal-zero/r2-audit-G3.md` R2-G3-01）。
- 原始需求：额度错误/限额提示回合的 quota-stop 登记遭遇 state.json 写盘失败（损坏/磁盘满/Windows 文件锁 EPERM）时不得丢失：登记进入与闸门拒绝消息同型复用的持久 spool（同一目录、同一原子写与「登记成功后才删文件」语义），账本恢复后自动重放恰好一次，切号后的自动续接不因瞬时写盘失败而缺席；任何日志不出现明文邮箱或凭据。
- 验收场景与真实宿主契约：
  1. 真实 StateStore 失败路径（损坏账本致 update 拒绝）下 recordQuotaStop 不丢失登记：spool 文件落盘，账本修复后启动/tick 摄取重放为 confirmed/pending 的 pendingResumes 条目并删除文件；重复摄取不重复登记。
  2. 重放仍失败时保留文件待下一轮；sentKeys 已结算的回合重放被判重且文件照常删除；quota-notice 保持未确认形状、同回合后续 quota-error 原位升级；与闸门 spool 同目录共存互不消费；损坏 spool 文件跳过不抛错；插件重启后文件仍可完整读回。
- 验证级别：`auto`
- 自动化验证：
  - `tests/quota-stop-spool.test.ts` :: `R2-G3-01: a ledger write failure spools the quota-stop registration instead of losing it`
  - `tests/quota-stop-spool.test.ts` :: `R2-G3-01: after the ledger recovers the spooled registration replays exactly once and the file is acked`
  - `tests/quota-stop-spool.test.ts` :: `R2-G3-01: a replay that still fails keeps the spool file for the next round (crash-safe, no loss)`
  - `tests/quota-stop-spool.test.ts` :: `R2-G3-01: quota-stop and gate-blocked spool records coexist in one dir without cross-ingestion`
  - `tests/runtime-paths.test.ts` :: `renameAtomic win32 transient EPERM/EACCES/EBUSY retries with bounded backoff then succeeds`
  - `tests/runtime-paths.test.ts` :: `renameAtomic win32 persistent EPERM exhausts retries and rethrows the original error object`

### REQ-09：软额度用尽同步转译出错态，实测确认防绕过，切号/续跑全路径恢复
- 状态：`active`
- 来源：用户原始指令（2026-12-21 `paseo-island/dispatch-106c-r34-ag-quota-error.md` R34；用户反馈：账号额度用尽时手机灵动岛弹「已完成」🟢，实际应报「出错」🔴）。
- 原始需求：账号额度用尽时灵动岛应报「出错」（复用既有错误态）而非假「已完成」；无切号或切号未续跑时保持出错态；自动或手动切号并续跑（含自动续跑与手动发消息）后自动恢复为运行中及后续真实状态。软额度通知必须经实时额度 API 实测确认，不得绕过；假阳性证伪不得误切号。
- 验收场景与真实宿主契约：
  1. 桥接同步转译（真实子进程进程级验证）：外层 session/prompt 命中软额度尾文本特征（agy 1.5.31/1.6.x scoped/credits/legacy 措辞）时，原 end_turn 帧被替换为 JSON-RPC 错误 `{ code: -32042, message: <末尾提示行经 redactDiagnostic 脱敏限长>, data: { source: 'agy-bridge', kind: 'quota-notice' } }` 同步输出，绝不向下游转发 end_turn；内层自动续跑命中软额度同样以该错误结算外层（settleOuter 保留 code/message/data 并替换为外层 id）。Paseo 0.22.1 契约（acp-agent.js:1582 summarizeACPRequestError → turn_failed(code="-32042") → finalizeForegroundTurn lifecycle="error" + raiseErrorAttention；lifecycle/index.js:296 agent.turn.after outcome.failed）使灵动岛 classify.ts 错误态优先报 🔴。普通回复、代码块/引用内额度文本、noticeExcluded 一律保持 end_turn 不误杀；硬额度错误帧保持原码不重转译。
  2. 实测确认防绕过：守护层导出 `BRIDGE_QUOTA_NOTICE_ERROR_CODE="-32042"` 与 `isBridgeQuotaNoticeFailure`；`isExplicitQuotaFailure`/`isQuotaSuspectFailure` 均排除该码（不刷 quota-suspect 日志）；agent.turn.after 优先把 -32042 失败登记为未确认 quota-notice（绝不写 quota-error、绝不提前确认），强制活体 polling 经 reconcileQuotaNotices 实测裁决；IPC onQuotaStop 热重载丢失时钩子兜底登记，同 agentId+turnId 幂等去重；硬额度错误保持 quota-error 立即确认。
  3. status="error" 会话五条路径闭环（含最坏时序竞态）：①无切号（关闭自动切号或全池 0 额度）保持出错态不误清；②实测确认→自动切号纳入重载集合→重载到新号→允许 ["idle","closed","error"] 补发续跑恢复运行态；③未确认 quota-notice 遇其他原因自动切号：连接桥接经 seenBridgedIds/closeAll 关闭清单纳入重载集合，桥接脱离或重载失败落 closed 时经统一保护集（#quotaProtectedIds：已确认非 switch + 未确认 quota-notice）仍纳入 live/重载集合且 #pruneInactiveTxIds 不误裁剪；④手动切号 manualErrorIds 重载全部出错会话，有已确认待续跑则自动续跑、切到 0 额度号正余额核验拦截不误发、无待续跑等用户手动发消息；⑤假阳性被新鲜健康读数证伪即删除条目，绝不触发误切号。切号重载保留错误注意力（reopenAgentSession preservedAttention），新回合 turn_started 清除错误注意力并置 running（agent-manager.js:6047-6050），灵动岛自动恢复 🔵 及后续真实状态。
- 验证级别：`auto`
- 自动化验证：
  - `tests/quota-notice-bridge.test.ts` :: `R34-B1: outer soft-quota end_turn is translated to a synchronous -32042 JSON-RPC error (all agy wordings)`
  - `tests/quota-notice-bridge.test.ts` :: `R34-B2: inner auto-continue hitting a soft-quota notice settles the OUTER turn with the same -32042 error`
  - `tests/quota-notice-bridge.test.ts` :: `R34-B3: normal replies, fenced/quoted/mid-text quota references and noticeExcluded keep end_turn (no false kill)`
  - `tests/quota-notice-bridge.test.ts` :: `R34-B4: translated error message is the redacted final notice line only (whitespace collapsed, bounded, no prefix leakage)`
  - `tests/quota-notice-bridge.test.ts` :: `R34-B5: hard quota error frames keep their original code and are NOT retranslated to -32042`
  - `tests/quota-notice-gate.test.ts` :: `R34-G1: BRIDGE_QUOTA_NOTICE_ERROR_CODE and isBridgeQuotaNoticeFailure are exported and match only the trimmed -32042 code`
  - `tests/quota-notice-gate.test.ts` :: `R34-G2: isExplicitQuotaFailure excludes the bridge notice code even with quota-shaped message text`
  - `tests/quota-notice-gate.test.ts` :: `R34-G3: isQuotaSuspectFailure excludes the bridge notice code (no unmatched-warning spam)`
  - `tests/quota-notice-gate.test.ts` :: `R34-G4 wiring: agent.turn.after prioritizes the bridge notice as UNCONFIRMED quota-notice with forced live polling`
  - `tests/quota-notice-gate.test.ts` :: `R34-G5 wiring: isExplicitQuotaFailure and isQuotaSuspectFailure both exclude the bridge notice code at the root`
  - `tests/transaction.test.ts` :: `R34-T1 路径1+兜底去重：无切号时错误态保持，未确认通知不派发，IPC/钩子双登记幂等，硬错误原位升级`
  - `tests/transaction.test.ts` :: `R34-T2 路径2：实测确认 → 自动切号重载 error 会话 → 自动续跑恰好一次恢复运行态`
  - `tests/transaction.test.ts` :: `R34-T3 路径3竞态A：未确认 quota-notice 的 error 会话遇其他原因自动切号，连接桥接被 closeAll 关闭后纳入重载集合`
  - `tests/transaction.test.ts` :: `R34-T4 路径3竞态B（最坏时序）：重载失败落 closed 的未确认通知会话绝不被 prune 误裁剪，恢复轮重载核验`
  - `tests/transaction.test.ts` :: `R34-T5 路径3竞态C：桥接短暂脱离时 closeAll 的关闭清单仍是重载集合权威（迟到连接不逃逸）`
  - `tests/transaction.test.ts` :: `R34-T6 路径3竞态D：桥接已脱离且无关闭清单提示时，未确认通知的 error 会话仍纳入重载集合`
  - `tests/transaction.test.ts` :: `R34-T7 路径4：手动切号重载全部 error 会话；有已确认待续跑则自动续跑，切到 0 额度号不误发，无待续跑等用户手动发消息`
  - `tests/transaction.test.ts` :: `R34-T8 路径4边界：手动切到 0 额度号，已确认待续跑不误发（正余额核验拦截）`
  - `tests/transaction.test.ts` :: `R34-T9 路径5：假阳性软额度通知被实测证伪即删除，绝不触发误切号，错误态交由用户手动恢复`

### REQ-10：切号期间禁止目标续跑打扰切号，落定后按需续跑（跨插件协同 session-workbench）
- 状态：`active`
- 来源：用户原始指令（2026-12-21 `paseo-island/dispatch-107c-r37-switch-goal-sync.md` R37；本机 cage daemon.log 第一手实证 2026-12-20T23:10:33Z–23:11:02Z：选举命中目标开始切号关闸仅 1.08 秒后，session-workbench 不知情发出 goal-continue 合成续跑撞 agy-bridge 闸门，触发假 turn_failed 与手机推送；被拦下的合成消息进入 gate-blocked 补发队列在切号完成后被盲目原样补发）。
- 原始需求：真实切号期间目标引擎的合成续跑/接力/重试不得撞闸打扰切号；切号权威侧原子发布 switch-guard.json 协同文件（仅相位/闸门/放行名单/待续跑名单等协调状态，严禁邮箱/令牌/凭据），目标引擎据此暂缓、落定后按权威快照按需续跑；闸门拦下的合成 goal-continue/goal-relay 消息绝不登记补发（防切号后盲目原样重发），人工消息与 goal-set/goal-update/goal-pause/goal-exit/goal-complete-exit 通知完整保留照常补发。
- 验收场景与真实宿主契约：
  1. `server/switch-guard.ts` 守卫文件原子写入（tmp+renameAtomic、0o600、目录 0o700），序列化写队列防并发乱序；相同内容仅心跳超节流间隔（默认 30s，对齐闲置 tick）或状态变更时落盘；写盘失败降级一条脱敏 warn 绝不崩主流程，后续写入可恢复；dispose 写回 active:false/phase:idle/quotaWaiting:false 释放态，插件重载/停止绝不锁死下游目标引擎。派单 109-B（F4）：SwitchGuardFile/State/StateInput 新增可选布尔 quotaWaiting（保持 version 1 向后兼容，零凭据零邮箱）；deriveSwitchGuardState 计算 quotaWaiting = !active && !gateBlocked && 输入 quotaWaiting && pendingResumeAgentIds 非空（任何真实切号/关闸/恢复/续跑进行中自动 false）；update 去重签名纳入 quotaWaiting（翻转立即落盘不被心跳节流吞掉）。
  2. active 判定仅由真实切号事务相位（draining/switching/reloading/resuming/recovery）、关闸、在飞 job、processResumes 在跑或已确认待续跑约束；选举 wait 全耗尽（无事务、闸门开）与闲置未确认 quota-notice 保持 active:false/phase:idle，绝不卡死目标模式；recovery 相位经 broker allowedAgentIds 放行已核验健康会话；pendingResumeAgentIds 覆盖 switch/quota-error/已确认 quota-notice/可投递 gate-blocked（去重排序），排除未确认与 needs-user-check。
  3. `#recordBlockedPrompt` 合成消息双判别（派单 109-B F2 根治）：主判别经时间线权威 originalMessageId 识别 `session-workbench:goal-continue:` / `session-workbench:goal-relay:` 前缀；兜底判别经确定性纯函数 `isSyntheticGoalResumeText`（去前导空白/BOM 后严格匹配 sw 续跑/接力消息双行精确前缀，跨插件契约由 session-workbench tests/goal/prompt.test.ts 109-B 契约锁死断言锁定）——时间线未落定/读取失败/无未消费匹配（originalMessageId undefined）的真实最坏时序下合成续跑仍 ack+skip 零入队，杜绝切号落定后与目标引擎按需续跑重复/竞态；命中任一即跳过登记、ack spool 确认消费、记一条仅含 agentId/blockedId/matchedBy（messageId|text）的脱敏日志；人工消息（含口头引用续跑前缀的提问）与 goal-set/update/pause/exit/complete-exit 五类权威通知绝不误伤。
  4. 关键时机原子刷新：broker.setGate（含 allowAgentIds 变化）、startSwitch/#saveTx/#startJob 启动与结束、processResumes 启动与结束、recordQuotaStop/#markSent/#removePending/reconcileQuotaNotices 确认或丢弃/retryNeedsUserCheck/ingestBlockedPrompts、runTick 心跳（刷新 updatedAt 防长 recovery 被误判陈旧）。
  5. 派单 109-B（F4）全耗尽 wait 诚实展示：index.server.ts refreshSwitchGuard 传入 quotaWaiting = lastDecision.action==="wait" && pressure==="exhausted"；clearDecision 与 lastDecision 更新处零延迟触发刷新（runTick finally 兜底保留）。全账号耗尽进入 wait（无切号事务、闸门开）且存在已确认待续跑时守卫文件 quotaWaiting:true，读侧（session-workbench REQ-23）据此写 stalled/quota_wait 直白中文「所有账号额度已用尽，等待账号额度恢复后自动续跑」，消除 30s 心跳 < 90s resume-only TTL 导致的永久假黄「接力中」；账号恢复切号落定后按需自动续跑零重复。
  6. 派单 145-A（design-goal-state-machine 四点五节第 9 条，切号事实必须持久）：`SwitchGuardFile` 新增可选 `lastSwitch: { id: string, at: number }`，`id` 只用切号事务编号、`at` 为事务成功时间，不含账号名/邮箱/凭据，旧字段与 `version: 1` 不变。唯一触发点是 `SwitchEngine` 账本已持久化 `phase:"ready"` 且按切号前原始账号身份（`originPriorAccountId`/原始 `priorEmail` 对比最终 `accountId`/`targetEmail`）确认确实换到另一个账号；手动切号与自动切号都算，`index.server.ts` 经 `onSwitchSucceeded` 写入同一 `SwitchGuardWriter.recordSuccessfulSwitch`。凭据写入失败、取消、`recovery` 恢复关闸、续跑落定、重新登录或切到同一账号均不更新；`recovery` 后续真正到达 `ready` 才记录。writer 将 `lastSwitch` 纳入内容签名（事实变化立即落盘不受心跳节流）、后续 update/心跳/idle dispose 原样保留、构造时从既有守卫文件读回，同一事务编号幂等；持久化 `ready` 事务重启初始化可幂等补写。下游目标引擎首次见字段只记基线、编号变化且空闲才算切换，旧插件无字段保持受阻等用户。派单 154-C（C-01 终审修复）：`settleSuccess`、两处自动隔离出口（账号运行时核验健康但会话重载失败达上限；部分恢复重试耗尽隔离卡死会话）与手动 `skipUnverifiedRecovery` 全部改走唯一的 `#settleSwitchSuccess`，各出口原 `detail`/`outcomes`/触发范围/返回值不变；固定顺序经派单 224-A / AG-02 修订为“确认仍为当前未结算事务 → 持久化 `ready` → 仅在保存成功后再次确认账本当前仍是这条 `ready` 事务 → 放开闸门 → 通知成功事实 → 触发 `all` 续跑”，保存抛错或返回 `false` 时闸门保持原关闭态与已核验白名单（旧“先释放闸门后写盘”的 154-C 顺序已废止）；`server/transaction.ts` 全文件仅该函数一处写 `phase:"ready"`。`saveRecovery` 与成功落定统一经 `#saveTxIfCurrent`：在 `StateStore.update` 原子回调内复核未 disposed、当前事务 id 相同且非 `ready/canceled`，并读回 `StateStore.current` 确认生效；保存抛错或事务已被替换/已销毁时放弃，不写事实、不触发续跑。`onSwitchSucceeded` 回调抛错或守卫写盘失败仅降级，绝不把已保存成功的切号变成失败；重启 `initialize` 仍按事务编号幂等兜底补写。
- 验证级别：`auto`
- 自动化验证：
  - `tests/r37-switch-guard.test.ts` :: `R37-G1: switch-guard.json 原子写入完整字段契约，零邮箱零令牌，无残留 tmp`
  - `tests/r37-switch-guard.test.ts` :: `R37-G2: 并发更新序列化保序；相同内容按心跳节流，状态变更与超节流心跳立即落盘`
  - `tests/r37-switch-guard.test.ts` :: `R37-G3: 写盘失败降级为脱敏 warn 且不抛出，后续写入恢复`
  - `tests/r37-switch-guard.test.ts` :: `R37-G4: dispose 写回 active:false/phase:idle 的释放态`
  - `tests/r37-switch-guard.test.ts` :: `R37-S1: deriveSwitchGuardState 相位判定——真实切号/关闸/恢复/待续跑才约束，wait 全耗尽与未确认通知不卡死`
  - `tests/r37-switch-guard.test.ts` :: `R37-S2: pendingResumeAgentIds 覆盖 switch/quota-error/已确认 notice/可投递 gate-blocked，排除未确认与 needs-user-check；isResuming 随 processResumes 起落`
  - `tests/r37-switch-guard.test.ts` :: `R37-S3: 全切号相位采样驱动守卫状态——draining/switching/reloading 约束，recovery 放行已核验会话，ready 释放，wait 不卡死`
  - `tests/r37-switch-guard.test.ts` :: `R37-S3b: recovery 相位守卫放行已核验健康会话（allowedAgentIds），未核验会话仍被关闸约束`
  - `tests/r37-switch-guard.test.ts` :: `R37-B1: gate-blocked 跳过 goal-continue/goal-relay 合成续跑并 ack spool，完整保留人工消息与 goal-set/update/pause/exit/complete-exit`
  - `tests/r37-switch-guard.test.ts` :: `R37-B2: 真实 spool 文件摄取——合成 goal-continue 被跳过且文件删除，人工消息登记后可补发`
  - `tests/r37-switch-guard.test.ts` :: `R37-B3a: 真实续跑正文 + 空时间线（originalMessageId undefined）→ ack+skip 零入队`
  - `tests/r37-switch-guard.test.ts` :: `R37-B3b: 真实接力正文 + fetchTailTimeline 抛错 → ack+skip 零入队`
  - `tests/r37-switch-guard.test.ts` :: `R37-B3c: 真实续跑正文 + 时间线全部已消费（originalMessageId undefined）→ ack+skip 零入队`
  - `tests/r37-switch-guard.test.ts` :: `R37-B3d: 防误伤——originalMessageId undefined 时人工消息与五类目标通知照常登记`
  - `tests/r37-switch-guard.test.ts` :: `R37-S4: deriveSwitchGuardState quotaWaiting——仅全耗尽 wait + confirmed 待续跑为 true，真实切号/关闸/续跑自动 false`
  - `tests/r37-switch-guard.test.ts` :: `R37-G5: quotaWaiting 纳入写入去重签名、dispose 写 false，文件零邮箱零凭据`
  - `tests/r37-switch-guard.test.ts` :: `AG-01-W1: 非活动态（!active && !gateBlocked && !quotaWaiting）相同内容超心跳周期绝不重写 updatedAt，活动态仍心跳保鲜`
  - `tests/r37-switch-guard.test.ts` :: `AG-01-S5: suppressIdlePendingResumes 在非活动态清空 pendingResumeAgentIds 与 quotaWaiting，真实活动态仍透传`
  - `tests/fix229-ag-publisher.test.ts` :: `P1/P4 Publisher 基础：无事务开闸+idle；重复 republish 不重复广播 gate；pending/quotaWaiting/suppress/resuming 显示输入透传`
  - `tests/audit-145-last-switch.test.ts` :: `145-A/W1: writer 持久保存 lastSwitch，原字段与 version:1 不变，状态更新/心跳/dispose/重启写回均原样保留且零账号信息`
  - `tests/audit-145-last-switch.test.ts` :: `145-A/E1: 手动切号成功且 A→B 实际改变：ready 后写 lastSwitch{id=事务编号,at=completedAt}，续跑落定不重写`
  - `tests/audit-145-last-switch.test.ts` :: `145-A/E1: 自动切号成功且 A→B 实际改变：ready 后写 lastSwitch{id=事务编号,at=completedAt}，续跑落定不重写`
  - `tests/audit-145-last-switch.test.ts` :: `145-A/N1: 凭据写入失败不更新；重新登录/切到同一账号的事务即使 ready 也不更新`
  - `tests/audit-145-last-switch.test.ts` :: `145-A/N2: 凭据已写但会话核验未完成进入 recovery（恢复关闸/未成功）不更新；恢复续跑也不更新`
  - `tests/fix229-ag-publisher.test.ts` :: `C3 lastSwitch 投影：仅 committed ready 且真实换号才记录，先 applyGate 再事实再 writer.update；同账号/重登不写`
  - `tests/audit-145-ready-settlement.test.ts` :: `154-C/OUT-1 账号健康自动隔离落定 ready：写 lastSwitch 且事实先于续跑`
  - `tests/audit-145-ready-settlement.test.ts` :: `154-C/OUT-2 部分恢复自动隔离落定 ready：写 lastSwitch 且原返回/细节不变`
  - `tests/audit-145-ready-settlement.test.ts` :: `154-C/OUT-3 手动跳过异常会话落定 ready：写 lastSwitch 且续跑仍正常触发`
  - `tests/audit-145-ready-settlement.test.ts` :: `154-C/SAME-1 同账号恢复经由新落定出口到达 ready：不写 lastSwitch`
  - `tests/audit-145-ready-settlement.test.ts` :: `154-C/FAIL-1 ready 持久化失败：不写切号事实、不触发续跑、事务留在恢复态`
  - `tests/audit-145-ready-settlement.test.ts` :: `154-C/STALE-1 事务已被替换：放弃 ready 写入，不覆盖新事务、不写事实、不触发续跑`
  - `tests/audit-145-ready-settlement.test.ts` :: `154-C/GUARD-1 onSwitchSucceeded 抛错或守卫写盘失败：已成功切号仍 ready 并续跑`
  - `tests/audit-145-ready-settlement.test.ts` :: `154-C/RESTART-1 重启 initialize 兜底补写按 id 幂等：at 不被刷新、续跑不重复触发`
  - `tests/fix229-ag-commit-retry.test.ts` :: `R2-3 第二类耗尽→第三类持续重试：落定提交失败超过 30 s 后磁盘恢复，先提交 recovery 并重新核验当前账号，不直接宣布完成`

### REQ-11：凭据读取持续失败有界退避与日志节流（AG-01）
- 状态：`active`
- 来源：用户原始指令（2026-12-22 `paseo-island/dispatch-134c-ag-dsh-sw.md` AG-01 必修、AG-02 建议；依据 `artifacts/self-check-133/audit-133-g1.md`——公司-笔记本 Session 0 凭据库不可用 WinCred win32=1312 持续 UNAVAILABLE，旧代码每 30s tick 必拉起 credential-helper 并刷一条同质 error，约 4.2h 冲爆宿主 500 行/256KB 日志缓冲并同步膨胀 daemon.log，插件可观测性被摧毁）。
- 原始需求：凭据读取持续不可用时不得无界拉起凭据助手、不得以同质错误冲爆日志缓冲：readEmail 失败进入有界指数退避（默认 15s→30s→60s→120s→300s 封顶，可注入 readFailureBackoffMs 供确定性单测），退避窗内非 force 读取不拉起助手、直接抛带只读 fromFailureCache 标记的缓存错误（仍为 WinCredError 实例并保留原 code）；force:true 始终穿透实测；任一次成功或 invalidateCache() 立即清零退避。tick 失败日志仅首条与每第 10 条实际探测失败输出（附累计失败次数），退避缓存命中静默沿用 activeEmail，恢复时输出 1 条脱敏恢复日志并归零计数；switch-guard 连续写失败同型节流并在写入成功后输出 1 条恢复提示。
- 验收场景与真实宿主契约：
  1. WinCredService 失败负缓存：持续返回 UNAVAILABLE 的 WinCredRunner 替身（忠实真实 JSON 协议 status=unavailable→WinCredError UNAVAILABLE，模拟 win32=1312）+ 可控时钟，25 次 30s 间隔 readEmail({force:false}) 实际拉起有界（≤8，默认退避表下为 6 次）；缓存命中错误带 fromFailureCache:true 且保留原 code；force:true 穿透退避窗真实拉起（失败也计入退避）；恢复成功后退避清零、再失败从首档 15s 重新开始；invalidateCache() 立即清空失败退避状态。既有 wincred 单测意图核查：无「失败后未推进假时钟也未传 force 而预期二次拉起」的有效断言，零削弱。
  2. tick 日志节流门（index.server.ts createTickReadEmailReader，runTick 经其读取 activeEmail）：连续 25 个 tick 失败仅第 1/10/20 条实际探测失败输出脱敏 console.error（sanitizeLogText 漏斗+300 限长，AG-R1 升级含主目录归一，附累计失败次数），退避缓存命中期间零日志且沿用既有 activeEmail；随后探测成功输出恰好 1 条脱敏 console.info 恢复日志并归零计数；再次失败重新从首条开始。零退避注入（readFailureBackoffMs:[0]）确定性触发第 10/20 条阈值。
  3. switch-guard 写失败节流（server/switch-guard.ts #warn）：连续 25 次写失败仅首条+每第 10 条脱敏 warn（附累计次数），写入成功清零计数并输出 1 条恢复提示，再失败重新首条；绝不抛出崩主流程、后续写入可恢复（R37-G3 既有语义保留）。
  4. AG-02（测试夹具余量，非生产缺陷）：tests/open-model-config-retry.test.ts 加速 initialize 超时用例注入 AGY_OPEN_RETRY_INIT_TIMEOUT_MS 500→2000ms（生产默认 10s 不变）；第 2 次挂起永不响应仍稳定触发 initialize-timeout，第 3 次恢复在全套件并行负载下获得充足余量，消除间歇假红。
  5. AG-R1（派单 140-A，audit-138-z1 立项）：主目录路径脱敏按漏斗与边界统一收口——`server/error-log.ts` 新增导出 `redactHomePath`（与本仓已同步母版 `local-daemon-connection.ts` `redactHomePaths` 同构复用，不改母版同步文件；当前用户 home 按平台大小写规则匹配完整前缀、`\`/`/` 互通，其他用户 `X:\Users\<name>`、`/home/<name>`、`/Users/<name>` 段同样脱敏）并入 `sanitizeLogText` 漏斗（先脱敏、调用方再限长）；`maskEmails` 语义保持不变（notifications 部分掩码与 account-provider 审计标识依赖原语义）。全出口横扫收口：`switch-guard.ts #warn`、`transaction.ts safeJobErrorMessage`、`wincred.ts` 重建 warn、`index.server.ts` logAsyncFailure/attemptAccountProviderStart/tick/quota-suspect（修复原 slice 先于掩码顺序缺陷）/legacy cleanup/startup 两处均升级 `sanitizeLogText`；`readErrorLogTail` 面板展示行经漏斗零主目录。新增 `server/rpc-boundary.ts`（`wrapPluginHandler`/`sanitizeRpcError`/`RPC_BOUNDARY_MARKER`），`index.server.ts` 全部 4 个 RPC 注册经 `handleSanitized` 统一包装（resumeQuotaTurns 的 stateStore.update 原子写失败原样重抛含主目录 fs 错误——宿主 describeError 仅透传 message，plugin-process.js:19-21/:850 第一手实证；control 既有中文/路径守卫保留，包装幂等）；取消类错误原样透传、name/code/固定文案保留、store 内部原始错误不改写。`runtime/agy-bridge.mjs` `redactDiagnostic` 与 `sanitizeLogText` 增自包含同构 `redactHomePaths`（先脱敏后限长），`runtime-assets.generated.ts` 经 `npm run generate:runtime` 再生成。真实子进程验证软额度提示转译错误与顶层 catch stderr 零主目录；结构性断言新增 RPC 未走包装自动红。
  6. 派单 140-A 补充（统一验收样例）：路径脱敏升级双层——`error-log.ts` 统一扫描器（与 MFO/RWS/SW 139 横扫及 dsh 同语义，自包含；母版同步文件不改）：引号内整段遮罩、UNC/`\\?\`/file:///盘符正反斜杠/POSIX 绝对路径全覆盖、无引号跨空格延伸（后续段含分隔符/扩展名/中文才继续，遇普通词/分隔符/URL 协议头/行尾停止）、全角标点硬边界、宁多遮不漏、幂等、先脱敏后截断。`redactHomePath`（日志级）主目录类整段归一 `~`，非主目录绝对路径保留用于排障；新增 `redactAbsolutePaths` 与 `sanitizeDisplayText`（显示级：邮箱+全路径+凭据+公网 IP）。显示级接线：`sanitizeRpcError`（RPC 抛错）、`readErrorLogTail` 面板展示行、bridge `redactDiagnostic`（转译错误交宿主）；日志级保持：console 各出口 `sanitizeLogText`、bridge `sanitizeLogText`（stderr）。功能数据显式保留：正常 URL/MIME/命令/纯中文、账号邮箱展示与 agentId 等。统一验收：`tests/fixtures/path-redaction-vectors.json`（20 条合成样例仓内副本）+ `tests/path-redaction-vectors.test.ts` 逐条 mustNotContain/mustContain/幂等 + 长前缀跨 180/200/300/400 截断边界（显示级全样例、日志级主目录类样例），bridge 函数经 vm 提取真实源码逐样例验收。
  7. 派单 143-A AG01（订阅边界不套 async）：`handleSanitized` 按契约种类路由（与真实宿主 `"event" in contract` 判别一致）——含 `event` 的 `statusUpdates` 经同步 `wrapPluginSubscription` 原样保留返回值与清理函数，同步抛错经 `sanitizeRpcError` 脱敏后同步重抛；其余 RPC 保持 async `wrapPluginHandler` 与既有取消透传/name/code/原对象不改写语义。真实 0.22.2 `subscription-handlers.js` 生命周期回归绑定见 REQ-07 的 7 条 `tests/subscription-boundary-ag01.test.ts`。
- 验证级别：`auto`
- 自动化验证：
  - `tests/wincred-backoff.test.ts` :: `AG-01-B1: readEmail 持续 UNAVAILABLE`
  - `tests/wincred-backoff.test.ts` :: `AG-01-W3: switch-guard 连续 25 次写失败仅首条+每第 10 条 warn`
  - `tests/tick-read-email-throttle.test.ts` :: `AG-01-B2 wiring: runTick 经节流门读取 activeEmail`
  - `tests/tick-read-email-throttle.test.ts` :: `AG-01-B2 behavior: 默认退避下 25 tick 仅首条 error`
  - `tests/tick-read-email-throttle.test.ts` :: `AG-01-B2 threshold: 零退避注入下 25 次实际探测失败仅第 1/10/20 条 error`
  - `tests/r37-switch-guard.test.ts` :: `R37-G3: 写盘失败降级为脱敏 warn 且不抛出，后续写入恢复`
  - `tests/home-redaction-ag-r1.test.ts` :: `AG-R1 漏斗：sanitizeLogText 主目录变体归一为 ~（maskEmails 语义不变）`
  - `tests/home-redaction-ag-r1.test.ts` :: `AG-R1 漏斗：先脱敏后截断——主目录跨 200/300/400 字截断边界不泄漏用户名残片`
  - `tests/home-redaction-ag-r1.test.ts` :: `AG-R1 readErrorLogTail：error.log 中的主目录路径不得进入面板展示行`
  - `tests/home-redaction-ag-r1.test.ts` :: `AG-R1 switch-guard：写失败 warn 的主目录归一且错误码可读（节流保留）`
  - `tests/home-redaction-ag-r1.test.ts` :: `AG-R1 RPC 边界结构性：全部 server.handle 注册经统一脱敏包装（新增未包装自动红）`
  - `tests/home-redaction-ag-r1.test.ts` :: `AG-R1 泄漏源证明：StateStore.update 原样重抛含主目录的 fs 错误（store 内部保留原始错误）`
  - `tests/home-redaction-ag-r1.test.ts` :: `AG-R1 bridge：软额度提示转译错误中的主目录路径归一（真实子进程 redactDiagnostic）`
  - `tests/home-redaction-ag-r1.test.ts` :: `AG-R1 bridge：顶层 catch stderr 的主目录路径归一（真实子进程 sanitizeLogText）`
  - `tests/home-redaction-ag-r1.test.ts` :: `AG-R1 sanitizeRpcError：主目录变体/类型码保留/固定文案不变/原对象不改`
  - `tests/home-redaction-ag-r1.test.ts` :: `AG-R1 取消类错误原样透传：AbortError/CanceledError/ABORT_ERR 不得变成普通失败`
  - `tests/error-log-funnel-wiring.test.ts` :: `AG-R1 wiring: the funnel redacts home paths and the bridge carries the same rule`
  - `tests/browser/ui.test.mjs` :: `AG-R1: 主机降级 error.log 面板展示行零主目录——真实漏斗 readErrorLogTail + 真实渲染像素可见`
  - `tests/path-redaction-vectors.test.ts` :: `显示级全路径遮罩 + mustContain + 幂等`
  - `tests/path-redaction-vectors.test.ts` :: `日志级主目录类达标 + mustContain + 幂等`
  - `tests/path-redaction-vectors.test.ts` :: `字截断边界仍不残留`
  - `tests/path-redaction-vectors.test.ts` :: `bridge redactDiagnostic 显示级 + sanitizeLogText 日志级`

### REQ-12：测试门禁挂起防线与有界收尾（S1/S2）
- 状态：`active`
- 来源：用户原始指令（派单 137-A，依据 `artifacts/self-check-133/audit-136-z1.md` §3.1——134-C 首跑单 worker 空转挂起约 19 分钟；S1 无界浏览器/服务器收尾与 S2 无界 setInterval 残留句柄为仓侧可修复挂起机制，「与本仓修复无关」的旧归因不成立）。
- 原始需求：测试门禁不得在负载/浏览器意外退出下无限挂起：verify:ui 的浏览器/服务器收尾必须有界（每步 5s 超时帽 + SIGKILL 兜底 + `server.closeAllConnections()` + try/catch 故障隔离，不吞主失败、不翻退出码）；测试夹具的轮询等待必须有界且完成/超时必清定时器（aborted 用例不留残留句柄）；`npm test` 必须带 `--test-timeout` 使卡死用例快失败而非无限挂起。
- 验收场景与真实宿主契约：
  1. `closeWithTimeout`：永不 settle 的 close 在超时帽内被拒绝并触发 SIGKILL 兜底恰一次；close 抛错被故障隔离并记脱敏诊断（home 前缀归一 ~ + 限长）；默认超时帽 5s（SW-01 契约）；onTimeout 自身抛错亦 best-effort 隔离。
  2. `tests/browser/ui.test.mjs` after() 经 `createBoundedTeardown` 收尾（closeAllConnections + SIGKILL + 故障隔离），不得残留无界 `browser?.close()` / 裸 `server?.close` 模式。
  3. `waitForCondition`：条件成立即 resolve；条件永不成立在自身界内 reject 且 interval 必清（拒绝后 tick 计数不再增长，无残留句柄）；`quota-review-rework.test.ts` 两处 joiner 等待均经其替换，不得残留无界 setInterval。
  4. `npm test` 带 `--test-timeout=120000`（按单测最慢基线留足余量、高负载不误杀正常测试；用例显式 `{timeout}` 保留自身值）。
  5. 真实浏览器套件（`tests/browser/ui.test.mjs` 5 项真实点击/像素用例）在有界收尾下连跑全绿、退出码 0、无残留句柄挂起（`npm test` 串入 `verify:ui`，收尾保护真实 E2E 门禁本身）。
- 验证级别：`auto`
- 自动化验证：
  - `tests/teardown-bounded.test.ts` :: `S1-U1: a never-settling close is rejected by the timeout cap`
  - `tests/teardown-bounded.test.ts` :: `S1-U1b: the default timeout cap is 5s`
  - `tests/teardown-bounded.test.ts` :: `S1-U2: a rejecting close is isolated`
  - `tests/teardown-bounded.test.ts` :: `S1-U3: a throwing onTimeout is best-effort isolated`
  - `tests/teardown-bounded.test.ts` :: `S1-U4: teardown diagnostics are home-redacted and capped`
  - `tests/teardown-bounded.test.ts` :: `S1-W1 wiring: ui.test.mjs after() uses the bounded SW-01 teardown`
  - `tests/bounded-wait.test.ts` :: `S2-U1: waitForCondition resolves once the condition becomes true`
  - `tests/bounded-wait.test.ts` :: `S2-U2: a never-true condition rejects within its own bound`
  - `tests/bounded-wait.test.ts` :: `S2-U3: after rejection no residual interval handle keeps firing`
  - `tests/bounded-wait.test.ts` :: `S2-W1 wiring: quota-review-rework uses the bounded wait`
  - `tests/browser/ui.test.mjs` :: `A3/L1: 移动端设置入口在忠实 PageLayout 壳体内无 flex:1 塌陷`

### REQ-13：Windows 无桌面后台会话读不到凭据时说明原因并暂停凭据依赖操作（R59/R60，派单 152-B）
- 状态：`active`
- 来源：用户原始指令（2026-12-23 `artifacts/self-check-133/dispatch-152.md` §B R59/R60，经主控变更改为分批发版、本仓单独收口；现场：笔记本 Paseo 运行在 Windows 会话 0 无桌面，WinCred 恒返回 1312，页面仅“操作未完成，请刷新状态后重试。”“尚未检测到生效中的本机登录账号”，自动切号仍“监控中”）。
- 原始需求：① 服务端把 win32=1312 识别为单独的结构化状态，与“未登录（not-found/null）”“偶发读取失败（普通 UNAVAILABLE/其他 win32/超时/解析失败）”区分，并沿用现有失败退避与日志节流；② 页面显示一条明确提示：“Paseo 正运行在没有桌面的后台会话，Windows 不允许读取登录凭据。请在这台电脑的桌面上退出并重新打开 Paseo。”；③ 此状态下自动切号不得显示“监控中”，改为“已暂停 · 无法读取凭据”，自动切号本身不发起；手动切换、添加账号等需要凭据的操作给出同一原因，不再是笼统“操作未完成，请刷新状态后重试。”；④ 凭据恢复可读后自动解除，无需用户操作；⑤ 其他真实错误不得被套用这条提示。
- 验收场景与真实宿主契约：
  1. 服务端单一权威：`server/wincred.ts` 仅在助手返回 `status=unavailable` 且经白名单 `safeStderrTail` 过滤后的结构化诊断精确为 `credential-helper win32 <异常类型> win32=1312` 时，抛 `WinCredError.code="SESSION0_UNAVAILABLE"`、`win32Code=1312`，并在服务实例只读 `credentialAccess` 置 `{status:"session0-unavailable",win32Code:1312}`。读成功（含 null 未登录）或实际探测到其他错误即清空；普通 UNAVAILABLE、win32=5/13120/前导零、非结构化 stderr、`status=ok` 噪声、写入 `unknown-result` 均不置位。失败负缓存命中保留原结构化 code/win32 与 `fromFailureCache:true`，不新增探测、不刷日志、不清状态；真实探测成功自动清空。`WinCredRunner` 注入替身可返回纯 stdout（兼容旧测）或 `{stdout,stderr}` 真实双子进程形状。
  2. 快照契约：`snapshotSchema.credentialAccess` 可选且仅接受 `{status:"session0-unavailable",win32Code:1312}`；旧快照缺省合法。`quotaAutomation.status` 新增独立 `paused-credentials`，阻塞时优先于 inFlight/recovery/backoff/cooldown/recommended/watching，原因为“Windows 登录凭据当前不可读，自动切换已暂停；恢复可读后自动继续。”，不输出推荐目标；恢复健康后回到既有 watching/off/等状态。
  3. 自动切号门控：`runTick` 在 `wincred.credentialAccess` 为结构化阻塞时跳过 `engine.maybeAutoRecover()`，且自动切号分支在进入 `evaluateAutoSwitch`/`startSwitch(auto:true)` 前显式检查阻塞——即使 `activeEmail` 还缓存着上次成功账号也不发起；自动 `startSwitch` 仍只有被门控的这一处。恢复由既有 tick 退避到期真实探测成功或手动凭据动作 `force:true` 成功自动完成，无需用户操作/重启。
  4. 手动动作统一原因：`server/credential-access.ts` 是唯一动作守卫（`index.server.ts` control 主 try 在所有需凭据分支前调用）。凭据依赖动作：`switch`、`retry`、`remove`、`authorize`、`submit-authorization`、`complete-authorization`、`skip-recovery`、`reload-session`；非凭据动作：`refresh`、`recheck`、`cancel`、`cancel-authorization`、`set-auto-switch`、`set-auto-continue`、`retry-resume` 不被拦截。阻塞时守卫以 `wincred.readEmail({force:true})` 实测一次：仍 1312 → 固定中文原因（无底层诊断/WinCred 前缀）；已恢复 → 服务状态自动清零并放行；其他错误 → 原样透传。control catch 对任何竞态冒出的结构化 1312 统一映射固定原因，其他 BackendError/中文校验/兜底逻辑不变。
  5. 页面与交互：`client/view-state.ts credentialAccessNotice` 仅对结构化 1312 产出固定原文；`client/accounts-screen.tsx` 在桌面路由与移动设置入口共用的内容顶部渲染唯一 `credential-access-notice` 提示（`accessibilityLiveRegion="polite"`）。自动切号标题由 `paused-credentials` 映射为“自动切号 · 已暂停 · 无法读取凭据”（非“监控中”），状态点为警告色；恢复推送后提示自动消失并恢复“自动切号 · 监控中”。真实浏览器覆盖 1280×900 桌面与 390×844 移动端设置入口：提示像素可见、不越出视口、无横向溢出；真实点击“添加账号”与“切换账号→确认切换”后 toast/红色错误横幅显示同一固定原因，不出现“操作未完成，请刷新状态后重试。”；截图存 `artifacts/self-check-133/fix-152/ag-browser/`。
- 验证级别：`auto`
- 自动化验证：
  - `tests/credential-session0.test.ts` :: `R59-P1/R59-S1: 真实助手 stderr win32=1312 + status=unavailable 被识别为独立结构化错误，重启新实例同样识别`
  - `tests/credential-session0.test.ts` :: `R59-E1/E2/B2: 未登录、偶发读取失败、其他 win32/畸形诊断/status=ok 噪声均不得套用 1312 状态`
  - `tests/credential-session0.test.ts` :: `R60-E1/E2/S2 + R59-P1 write: 动作守卫只拦凭据依赖动作；阻塞时强制探测成功即放行，仍 1312 给同一中文原因，其他错误原样透传`
  - `tests/credential-session0.test.ts` :: `R59-B1: 结构化 1312 沿用现有退避与日志节流——25 tick 有界探测、缓存命中保留结构化码且静默、恢复 1 条 info 清零后再败首条`
  - `tests/credential-session0.test.ts` :: `R59-S2/R59-E3: 可读→1312→可读——15s 成功缓存内不误报，TTL 到期实际失败才阻塞，实际成功自动清除，非 1312 实际错误不冒用提示`
  - `tests/credential-session0.test.ts` :: `R59-P2/R60-B2: snapshotSchema 携带结构化凭据状态，只接受 1312 枚举；旧快照缺省仍合法`
  - `tests/credential-session0-wiring.test.ts` :: `R60-E3/R60-S3 wiring: 1312 阻塞优先于 inFlight/决策，自动切号状态为 paused-credentials，且不发起 maybeAutoRecover 或 startSwitch(auto:true)`
  - `tests/credential-session0-wiring.test.ts` :: `R60-E1/E2 wiring: control 凭据动作在唯一主 try 内先过 guard，且 catch 将任何竞态 1312 错误统一映射为固定原因（其他错误不映射）`
  - `tests/credential-session0-wiring.test.ts` :: `R59-P2 wiring: buildSnapshot 返回的 quotaAutomation/credentialAccess 经共享口径，不把普通读取失败或未登录当 1312`
  - `tests/credential-access-view.test.mjs` :: `R60-P1/P3/B1: 只有结构化 1312 才产出固定原文提示，恢复/缺省/其他状态均不显示`
  - `tests/credential-access-view.test.mjs` :: `R60-B1: extractSafeControlError 接受服务端固定中文原因，不替换为“操作未完成，请刷新状态后重试。”`
  - `tests/credential-access-view.test.mjs` :: `R60-P1/P3/E4: 自动切号开启且 paused-credentials 时保留独立状态与原因，可关闭开关，不显示推荐/等待恢复时间`
  - `tests/browser/ui.test.mjs` :: `R59/R60: WinCred 1312 结构化凭据提示——桌面与 390 宽移动真实布局、自动切号暂停、手动操作同一原因与恢复自动解除`

### REQ-14：初始会话 open 降级重试的尝试计数只反映实际拉起的子进程（派单 154-C 补修）
- 状态：`active`
- 来源：用户原始指令（2026-12-23 派单 154-C 主控裁决补修；承接 152-A 前置记录的产品边界：`runtime/agy-bridge.mjs` 的 `startOpenRetryBackoff` 在退避定时器前就 `st.attempt += 1`，而定时器醒来发现预算已耗尽时并不拉起新子进程，却按已递增的次数报告“已尝试 2 次”）。
- 原始需求：`runtime/agy-bridge.mjs` 的 open-retry `st.attempt` 只在真正调用 `spawnAgyChild()` 拉起下一子进程时递增；若预算在退避等待期间耗尽、定时器醒来 `rem <= 0` 直接失败结算，未拉起新子进程就不得虚报尝试次数——只拉起初始 1 个子进程时错误文案必须是“已尝试 1 次”。正常重试的次数上限、各档退避时长、重试/恢复/失败日志事件与阶段事件语义保持不变。
- 验收场景与真实宿主契约：
  1. `startOpenRetryBackoff` 不再提前递增 `st.attempt`：仅在退避定时器通过预算检查并调用 `spawnAgyChild()` 后执行 `st.attempt += 1`。`rem <= 0` 分支不调用 `spawnAgyChild()`，保持失败尝试计数为已实际拉起的次数。
  2. 全量核对 `st.attempt` 读取点：初始创建为 1；`openRetryCanRetry` 的 `st.attempt <= maxRetries` 语义不变（`maxRetries=2` 总共最多 3 次实际尝试，`maxRetries=1` 总共最多 2 次）；`openRetryBackoffWaitMs` 仍以当前实际尝试序号取 `backoffMs[attempt-1]`，首次重试取第 1 档、第二次重试取第 2 档；`startOpenRetryBackoff` 的 `retry` 日志仍记刚失败的当前实际尝试序号；`recovered`、`settledOpenRetryFailure` 的 `failed` 事件/错误文案“已尝试 N 次”只按实际拉起次数；阶段字段 `phase` 与 `open-retry-event` 控制事件结构不变。
  3. 使用测试专用 `tests/helpers/virtual-clock-preload.mjs`（`AGY_TEST_CLOCK_FILE`，真实子进程）进程级回归：`AGY_OPEN_RETRY_BUDGET_MS=10000`、`AGY_OPEN_RETRY_BACKOFF_MS=3000`、`maxRetries` 默认 2；初始（第 1 次）尝试降级后 bridge 已发 `retry` 事件并进入真实退避，测试把共享虚拟时钟推进到 `startedAt+budget`；退避定时器醒来 `rem<=0` 结算 `-32000`，fake 计数文件只写 1 次、错误文案含“已尝试 1 次”且不含“已尝试 2 次”，`failed` 事件 `attempt=1, maxAttempts=3, retryable=true, reason="open-retry-budget-exhausted"`，`retry` 事件恰一次、`attempt=1, backoffMs=3000`。
  4. 正常重试回归：`AGY_OPEN_RETRY_MAX=1`、初始与重试的第 2 个子进程都降级，最终文案“已尝试 2 次”、fake 计数文件为 2、`failed` 事件 `attempt=2, maxAttempts=2`、`retry` 事件一次且 `attempt=1, backoffMs=30, maxAttempts=2`；既有场景1（第 2/3 次健康恢复，`recovered.attempt` 分别为 2/3）、场景5 a) 默认耗尽 3 次/错误“已尝试 3 次”、场景5 b) 预算在第 2 次实际尝试后耗尽仍报“已尝试 2 次”全部保持绿。
  5. `runtime/agy-bridge.mjs` 修改后必须重跑生成 `server/runtime-assets.generated.ts` 与 `runtime/private-text-redaction.mjs`，`node scripts/embed-runtime.mjs --check` 零差异、`node --check runtime/agy-bridge.mjs` 通过；运行态嵌入资产与源码一致。
- 验证级别：`auto`
- 自动化验证：
  - `tests/open-model-config-retry.test.ts` :: `A4 场景5c（154-C）: 退避中预算耗尽只计已实际拉起的子进程；正常重试仍报实际尝试次数`

### REQ-15：安装/升级期只安装生产依赖，运行时产物入库且兼容用户机 Node v20.19.x（派单 154-C / v0.8.3）
- 状态：`active`
- 来源：用户原始指令（2026-12-23 主控验收 v0.8.2 后：公司-笔记本系统 Node v20.19.0，`paseo plugin update` 执行 `paseo-plugin.json` 第二条 build `node scripts/embed-runtime.mjs` 时因 `node:module` 不提供 `stripTypeScriptTypes` 失败，仍停在 ec77786；依赖由 b6daed8（144-A AG04）引入；`runtime/private-text-redaction.mjs` 与 `server/runtime-assets.generated.ts` 已入库且由 `tests/runtime-assets.test.ts` 的 `--check` 保证一致，安装时再生成多余且把安装绑定到用户机 Node 版本；`scripts/check-host-compile.mjs --managed-install` 写死只跑 `npm ci --omit=dev` 未执行清单全部 build，门禁因此未拦住）。
- 原始需求：① `paseo-plugin.json` 的 `build` 去掉 `node scripts/embed-runtime.mjs`，只保留依赖安装步骤（最终 `[["npm","ci","--omit=dev"]]`）；运行时生成只在开发期做（`npm run generate:runtime`），入库产物是否最新继续由现有 `--check` 测试（及嵌入/源文件逐项相等、staging 行为测试）把关；不改系统 Node、不要求用户升级 Node，也不给生成脚本添加 Node 版本兼容分支。② 本仓测试门禁先红后绿：断言清单 `build` 只含安装依赖步骤，不得在安装期执行仓库内脚本或运行时生成；在 v0.8.2 清单上必须红。③ 仓库内 `scripts/check-host-compile.mjs` 是母版同步文件，不在本仓单独修改；将“managed-install 应逐条执行清单声明的全部 build 步骤”的修改建议写入报告交主控统一改母版。④ 用官方免安装 Node v20.19.x 在干净副本中按新清单实际执行 build 成功，并用同一 Node 真实加载/启动 `runtime/agy-bridge.mjs` 与 `runtime/private-text-redaction.mjs` 证明运行时可用；若 bridge 在 Node20 上失败则停下汇报，不自行扩大修改。
- 验收场景与真实宿主契约：
  1. `tests/install-build-manifest.test.ts` 的 `154-C/INSTALL-1`：解析 `paseo-plugin.json`，`build` 必须严格等于 `[["npm","ci","--omit=dev"]]`；通用遍历也只允许 `npm ci` 且参数不得命中 `scripts/`、`embed-runtime`、`generate:runtime`。v0.8.2 清单（含第二项 `["node","scripts/embed-runtime.mjs"]`）实测红；删除第二项后绿。
  2. 生产运行时代码与入库生成物不变：`runtime/private-text-redaction.mjs`、`server/runtime-assets.generated.ts` 已随库提交；现有 `tests/runtime-assets.test.ts` 的嵌入源逐项相等、`node scripts/embed-runtime.mjs --check`、旧桥替换/幂等 staging、加载后忽略已删除 checkout 的 stale config 全部保持通过；`npm run generate:runtime` 仍只作为开发期生成入口，不给 `scripts/embed-runtime.mjs` 加 Node 兼容分支。
  3. 官方 Node v20.19.0 win-x64 zip 取自 nodejs.org 并经官方 `SHASUMS256.txt` SHA-256 核对；解压在 `artifacts/self-check-133/fix-154/` 下，仅在子进程/当前进程作用域内使用，不改系统 PATH、不改系统 Node（仍 v24.24.0）、不使用 7897 代理。干净副本由 v0.8.2 HEAD `git archive` 解出并覆盖为待发新清单、无 `node_modules`；由 Node20 的 npm 10.8.2 实际执行清单唯一 build 步骤 `npm ci --omit=dev`，exit0，生产依赖 `@getpaseo/client@0.22.3`、`ws@8.23.2`、`zod@4.6.7` 安装成功，devDependencies（typescript/playwright-core/react/react-test-renderer/@getpaseo/plugin）未被安装。
  4. 同一 Node20 直接动态加载干净副本的 `runtime/private-text-redaction.mjs`，导出 `redactPrivateText` 等可调用，真实调用对合成邮箱/主目录/Bearer/长令牌串完成脱敏；再以 Node20 真正启动干净副本 `runtime/agy-bridge.mjs`（ACP 模式，子 executor 也由 Node20 运行测试 fake），真实 stdin/stdout 完成 `initialize`（id1 `protocolVersion:1`）→ `session/new`（id2 返回含 model 选项的 configOptions `gemini-3-pro`）→ `session/prompt`（id3 `stopReason:"end_turn"`），stderr 为空，关闭父 stdin 后桥接 exit code 0，证明运行时在 Node20 可用（非只做 `--check`/语法检查）。
  5. 母版建议（不入本仓代码）：`scripts/check-host-compile.mjs --managed-install` 应从 `paseo-plugin.json` 读取并逐条执行 `build`（保持隔离副本、失败快退、输出原文），而非写死只跑 `npm ci --omit=dev`；由主控统一修改母版并同步各仓，避免其他仓安装步骤跳过清单 build。
- 验证级别：`auto`
- 自动化验证：
  - `tests/install-build-manifest.test.ts` :: `154-C/INSTALL-1 清单 build 只含依赖安装步骤，安装期不得执行仓库内脚本或运行时生成`
  - `tests/runtime-assets.test.ts` :: `generated runtime source matches all three maintained assets`

### REQ-16：进程退出断言遵循桥接有界终止契约（派单 154-C / v0.8.3 测试补丁）
- 状态：`active`
- 来源：用户原始指令（2026-12-23 主控放行继续发 v0.8.3 前处理偶发失败：`tests/open-model-config-retry.test.ts:148` 的同步 `pidExists(firstPid)` 在并发另一完整套件负载下偶发失败，隔离复跑通过；要求先按 `runtime/agy-bridge.mjs` 源码核实契约，若旧进程可能长期存活则停下汇报）。
- 原始需求：桥接 `terminateChild` 契约为立即终止旧子进程、最多 2000ms 后 SIGKILL 兜底，close/退出与 OS 回收异步，不承诺“新进程就绪时旧进程已同步消失”。核实不存在旧进程确实可能长期存活后，把过严的同步断言改为**有上限的等待**（2s 兜底加合理回收余量，超时仍判失败），不得删除断言或无限放宽；同文件约 372、457 行及其他测试的同类同步 `pidExists` 断言一并按各自契约核查处理；用故意不终止旧进程的方式证明新断言仍能抓到真实泄漏；单独提交并注明契约依据。
- 验收场景与真实宿主契约：
  1. 源码契约（`runtime/agy-bridge.mjs:1069-1084` `terminateChild`）：先 `proc.stdin?.end()`、立即 `proc.kill()`；`setTimeout(..., 2_000)` 内若 `proc.exitCode === null && proc.signalCode === null` 再无条件 `proc.kill('SIGKILL')`；`proc.once('close')` 清理定时器与旧日志。调用点（`startOpenRetryBackoff` 等）均为 fire-and-forget，无“旧进程已从进程表消失”的同步承诺。唯一本机偶发失败为并发高负载下新子进程已就绪而旧 PID 仍短暂可见；SIGKILL 兜底保证不会长期存活，隔离复跑通过，未发现需停下的长期存活缺陷。运行时源码不改。
  2. 测试新增 `PROCESS_EXIT_WAIT_MS = 3_000`（2000ms SIGKILL 兜底 + 1000ms OS 回收余量）与 `async waitForPidExit(pid, message)`：每 25ms 复查 `pidExists(pid)`，一旦退出立即通过；到达硬截止仍存活则 `assert.fail` 并报告 PID/3000ms/契约依据。三处同步断言全部替换为 `await waitForPidExit(...)`，无删除、无无限等待：场景1旧 agy 子进程 `firstPid`；场景6c重试子进程 `retryPid`（取消后 terminateChild 2s 兜底）；场景9b活跃子进程 `pid`（POSIX SIGTERM 清理，同样走 terminateChild）。全仓测试检索 `pidExists(`/`process.kill(pid, 0)` 仅该文件此三处测试断言（其余为生产源码自身 liveness 辅助），无其他测试同类同步断言遗漏。
  3. 正常路径回归：修改后完整 `tests/open-model-config-retry.test.ts` 通过套件互斥启动器 `suite-lock.mjs antigravity-accounts -- node --test tests/open-model-config-retry.test.ts`，exit0、**15 pass / 1 既有 Windows SIGTERM skip / 0 fail**、duration_ms 60895.4108（含场景1、场景6c 实际通过；场景9b 在 Windows 既有平台跳过）。
  4. 真泄漏反证：在 `artifacts/self-check-133/fix-154/v083-leak-proof/checkout` 隔离副本（不入 Git）故意令 `terminateChild` 立即 `return`、既不关闭 stdin 也不 kill 旧子进程，并仅在该副本重新嵌入 sabotaged bridge；运行同一修改后场景1，退出码1、断言失败“旧 agy 子进程已退出：PID 35544 在 3000ms 内仍存活（桥接契约：立即终止 + 2000ms SIGKILL 兜底 + 1000ms 回收余量）”，耗时6572ms；证明有界等待仍会抓到真实泄漏而非吞掉。仓库 `runtime/agy-bridge.mjs` 未改，反证后无残留 sabotage 进程。
- 验证级别：`auto`
- 自动化验证：
  - `tests/open-model-config-retry.test.ts` :: `A4 场景1: 降级 session/new 透明换新子进程重试，第2次/第3次恢复健康响应，旧子进程退出且日志清理，事件零泄漏`
  - `tests/open-model-config-retry.test.ts` :: `A4 场景6c: reopen 期间用户取消终止新子进程并结算 cancelled，日志清理`
  - `tests/open-model-config-retry.test.ts` :: `A3 场景9b: SIGTERM 终止活跃子进程并同步清理活跃日志，bridge 清洁退出 0`

### REQ-17：派单 207-C AG-01..AG-07 根治（SDK 0.22.4 对齐、连接释放/logger、额度分类重试与有界预算、额度日志节流、事务单飞、refreshQuota 并发、遥测通道）
- 状态：`active`
- 来源：用户原始指令（2026-12-24 派单 207-C，依据 `artifacts/self-check-204/audit-205-b.md` AG-01..AG-07/X-01）。**未发版**：仅推 `origin dev`，不改 `main`、不打 tag、不改版本号（版本号保持 `0.8.3`）；不删除任何证据。
- 原始需求：按派单 207-C 落实 AG-01..AG-07 七项根治契约，保持未发版、版本 0.8.3、既有用户硬约束与旧行为不变量不回归：
  1. AG-01/X-01：`package.json` 的 dependencies.`@getpaseo/client` 与 devDependencies.`@getpaseo/plugin` 精确升 `0.22.4`，`npm install` 只把 lock 的 `@getpaseo/{client,plugin,protocol,relay}` 与 node_modules 对齐到 0.22.4；生产 dependencies 零测试/废弃依赖污染；`paseo-plugin.json requirements.paseo` 为 `>=0.22.4`；同步母版门禁并更新 OVERVIEW 现时态 SDK 版本，未发布记录写在 CHANGELOG 顶部 `### Unreleased`（不把未发版写成已发）。
  2. AG-02：`PaseoLocalClient.dispose()` 在任何 await 前立即 close/abort 正在建立的连接并复查 `#disposed`（connect 返回前后），真实 0.22.4 SDK reconnect enabled 首次 connect 永不 reject 时不再死锁、零残留重连 timer；注入共享 `createSanitizedSdkLogger` 到真实 `createLeanHostClient` 接受的 `logger` 选项，正常连接/恢复 `reset()`，真实 SDK 诊断脱敏/节流且不回落裸 console。
  3. AG-03：取消对 429/5xx/TIMEOUT/EMPTY_QUOTA 的盲目 3 次秒级重试，尊重 Retry-After 交给单账号指数退避/下轮；仅白名单瞬时传输 reset/EOF/BUSY 保留恰好一次有界带抖动重试；`fetchFreshQuota` 传显式小预算 AbortSignal；scheduled 剩余预算不足不发起注定被截断的新尝试；空额度不锁号、不阻断自动化不变量。
  4. AG-04：额度失败日志在 onRead 终态出口按脱敏账号 hash+source+pass+reason/httpStatus 稳定键首条+每第 10 条或 10 分钟心跳并带抑制/累计计数；真实恢复成功 info 汇总并清零；内部重试只进最终汇总不逐尝试 warn；保留脱敏。
  5. AG-05：`SwitchEngine` 所有能启动/推进事务入口在第一个 await 前同步预留唯一单飞 token（失败立即释放、成功后与真实 job 原子绑定），延迟 readCurrentEmail/#saveTx 下 tick 自动恢复与手动 retry/skip/startSwitch 不交错覆盖 `#job`、不重复 reload/账本竞态，仅一个进入核心、另一路明确拒绝/等待。
  6. AG-06：`AccountProvider.refreshQuota` 多账号串行改有界并发（上限 5），每账号独立受共同 deadline 裁剪的 AbortSignal，按原 ids 顺序稳定返回，超时/失败各自 stale 不影响其他账号。
  7. AG-07：成功/中性遥测（election/prefetch/recovered/completed 等）走 `console.info`（stdout），仅失败/中止/熔断走 warn/error；严禁改 `runtime/agy-bridge.mjs` 的 stdout；受影响旧测试按新契约合法升级不删除覆盖。
- 验收场景与真实宿主契约：
  1. SDK 对齐：真实 0.22.4 宿主/asar 与仓内 node_modules 四包均 0.22.4；lock 的 version/resolved/integrity 同代且仅四包变化；根依赖仅 `@getpaseo/client`、`ws`，`@getpaseo/plugin` 仍 dev；`node scripts/check-host-compile.mjs --managed-install` 真实编译通过；`sync-gates --check --repos antigravity-accounts` 零 violation；OVERVIEW 现时态 `0.22.4`/`>=0.22.4`，CHANGELOG 顶部 `### Unreleased` 且最高已发布标题仍 v0.8.3，无虚构 v0.8.4。
  2. 连接/日志：真实 @getpaseo/client 0.22.4 `createLeanHostClient` 对关闭的本地回环端口拨号失败进入重连退避（真实 Timeout 句柄在），调 `dispose()` 在毫秒级（实测 <500ms 断言、约数十 ms）settle，之后无新增 SDK timeout、无迟到拨号、`connect()` 以已释放拒绝；真实 daemon 回非法帧 `{type:含合成邮箱/Bearer}` 触发 SDK `Message validation failed`，只经注入的 `createSanitizedSdkLogger` sink 输出（默认 console.warn/error 0 条），首条与第 10 条各一行、第 10 条带 `[throttled: 8 suppressed, total 10]`、长度 ≤800、无明文邮箱/令牌；断线重连成功回调清零 key 表，恢复后下一次失败立即作为首条不带 throttled。
  3. 额度分派：429/5xx/TIMEOUT/EMPTY_QUOTA 每个失败读只调 backend 1 次、0 次 sleep、仍记一条 readFailure 且 unavailability undefined；ECONNRESET 与 BUSY 各 2 次调用、1 次抖动延时（注入 random=0.5 时确定 500ms，范围 300–700ms），失败调用只记一次 readFailure/streak=1；`parseRetryAfterMs` 解析秒/HTTP-date/非法/负值，`BackendError.retryAfterMs` 携带，429 时 active nextRetryAt=now+120s、scheduledBackoffUntil=now+120s（取代 15s/60s）；`FRESH_QUOTA_VERIFY_TIMEOUT_MS` 小预算（8s）与 `createBoundedFreshQuotaFetcher` 传 `respectReadBackoff:true`+显式 AbortSignal，到期 abort 并快速拒绝；scheduled 剩余约 8s（<默认 10s 门槛）零 backend 调用、行 timeout、onRead skipped/DEADLINE、不记 readFailure；新鲜 scheduled 正常读取更新。
  4. 日志：稳定键首条+每第 10 条（total10 suppressed8，total20 suppressed9）+10 分钟心跳（total22 suppressed1）输出 warn JSON；不同 httpStatus/source/pass/account 为独立键；真实 ok 成功仅在曾有失败或 retry attempt>1 时输出一条 info `{event:"recovered",recovered:true,attempts,failures,suppressed,logged}` 并按账号清零（不影响其他账号）；中间内部重试失败不产生 onRead failed/warn，仅最终 ok attempt=2 汇总或最终 failed attempt=2 一次 warn；index onRead 静态只经 `quotaReadLogger.record`。
  5. 事务单飞：旧代码红基线明确失败（reservation 不可见/并发入口未拒绝）。修复后：手动 retry 先取 token 并暂停在延迟保存，tick `maybeAutoRecover` 见 inFlight 且不再发起第二次强制 read（readCalls=1），token 未释放前零 reload；释放后仅该 recovery job 完成 ready、reloadCalls=1、inFlight=false。tick 自动恢复持有 token 时手动 skip 立即 rejected /正在进行/、不另起凭据读，tick job 单独完成 reload=1。两个并发 startSwitch：第二个在 `isManagedLaunch` 首个 await 前立即 rejected /尚未完成/，`managedCalls=1`，最终仅第一个事务 ready。
  6. 并发：6 账号（首账号 500ms、后 5 个 100ms），perAccount=650ms/total=900ms，真实 socket 调用 refreshQuota 最大并发恰为 5、第一波后 4 个立即启动、第 6 个在快 lane 释放后约 100ms 启动（远早于慢头 500ms）、全部 live 非 stale 且响应顺序与 ids 一致、各账号额度值一一对应；另一组 3 个挂起+1 失败+1 健康，perAccount=80ms/total=220ms：5 个账号都获得互不相同的独立 AbortSignal，3 个挂起信号均 aborted=true，健康信号 aborted=false 且刷新为新值 0.55 非 stale，失败/挂起各自 stale=true 保留旧值 0.9，总耗时约一个 per-account 预算（断言 <190ms）。
  7. 遥测分级：纯分类 election keep/switch/wait 与 prefetch 均 info；auto-continue inner/backoff/dock/recovered/completed/stop max-per-turn/settle end_turn info，abort warn、breaker error、stop breaker error、settle error warn；open-retry retry/recovered/completed info、failed warn；host-health enter-degraded warn、exit-degraded info。静态接线：index 引入分级函数，`emitElectionLog` 经 `emitPluginLog(electionLogChannel(decision), electionLogLine(summary,reasonCode))` 且无 console.warn，auto-continue/open-retry/host-health 不硬编码 warn，`emitPluginLog` info→console.info；error 分支仍过 `sanitizeLogText(...).slice(0,300)` 满足旧 C2 漏斗断言；`runtime/agy-bridge.mjs` 未改、`embed-runtime --check` 通过。
- 验证级别：`auto`
- 自动化验证：
  - `tests/sdk-0224-alignment.test.ts` :: `AG-207C/AG-01: package pins and lock align exactly 0.22.4 and production dependencies stay free of test-only packages`
  - `tests/sdk-0224-alignment.test.ts` :: `AG-207C/AG-01/X-01: manifest requires Paseo >=0.22.4 and present-tense docs describe 0.22.4 with an Unreleased changelog section`
  - `tests/ag-207c-sdk-client.test.ts` :: `AG-207C/AG-02: real SDK reconnect backoff dispose settles in milliseconds with zero residual timers`
  - `tests/ag-207c-sdk-client.test.ts` :: `AG-207C/AG-02: real SDK diagnostics pass through the injected sanitized throttled logger and reset on recovery`
  - `tests/ag-207c-quota-retry.test.ts` :: `AG-207C/AG-03: 429/5xx/TIMEOUT/EMPTY_QUOTA fail fast with one attempt and no in-read sleep; only reset/EOF/BUSY retry once with bounded jitter`
  - `tests/ag-207c-quota-retry.test.ts` :: `AG-207C/AG-03: Retry-After is parsed and paces both scheduled and active per-account backoff without hammering 429`
  - `tests/ag-207c-quota-retry.test.ts` :: `AG-207C/AG-03: fetchFreshQuota passes an explicit small-budget AbortSignal bounded well below the 45s read timeout`
  - `tests/ag-207c-quota-retry.test.ts` :: `AG-207C/AG-03: scheduled refresh with insufficient remaining budget skips the doomed attempt without calling the backend`
  - `tests/ag-207c-quota-read-log.test.ts` :: `AG-207C/AG-04: quota failure log emits first line then every 10th occurrence and 10-minute heartbeat with suppressed and total counts`
  - `tests/ag-207c-quota-read-log.test.ts` :: `AG-207C/AG-04: a real recovery success emits one info summary and resets failure counters per account`
  - `tests/ag-207c-quota-read-log.test.ts` :: `AG-207C/AG-04: intermediate internal retry attempts never emit warn; only the final outcome is logged and retry-success reports a recovery info summary`
  - `tests/ag-207c-quota-read-log.test.ts` :: `AG-207C/AG-04 wiring: index onRead routes through the throttled logger instead of per-attempt console.warn`
  - `tests/transaction.test.ts` :: `AG-207C/AG-05: delayed manual retry save racing tick auto-recovery admits only one job and never overwrites #job`
  - `tests/transaction.test.ts` :: `AG-207C/AG-05: manual skip during tick auto-recovery is rejected before its first await and cannot settle underneath the running job`
  - `tests/transaction.test.ts` :: `AG-207C/AG-05: startSwitch reserves the single-flight token before its first await so a concurrent switch is rejected immediately`
  - `tests/account-provider.test.ts` :: `AG-207C/AG-06: refreshQuota fans out concurrently (cap 5) so a slow head never starves later accounts and original id order is preserved`
  - `tests/account-provider.test.ts` :: `AG-207C/AG-06: refreshQuota gives each account an independent AbortSignal trimmed by the shared deadline; failures and timeouts stay stale independently`
  - `tests/ag-207c-log-channels.test.ts` :: `AG-207C/AG-07: election/prefetch/recovered/completed neutral telemetry maps to info while failed/abort/breaker map to warn/error`
  - `tests/ag-207c-log-channels.test.ts` :: `AG-207C/AG-07 wiring: index.server emits neutral telemetry via console.info and only failures via warn/error`

### REQ-18：派单 215-A EMAIL-01 共享邮箱母版同步与 AG 运行时重建
- 状态：`active`
- 来源：用户原始指令（2026-12-24 派单 215-A，依据 `artifacts/self-check-204/final-audit-211-z1.md` EMAIL-01 与 `final-audit-211-z2.md` Z2-211-01/02/06）。**未发版**：仅推 `origin dev`，不改 `main`、不打 tag、不改版本号（保持 `0.8.3`）。
- 原始需求：同步舰队唯一共享脱敏母版并把 AG 全部诊断出口（`maskEmails`、`sanitizeLogText`、`sanitizeDisplayText`、注入真实 SDK client 的 `createSanitizedSdkLogger` 与 `runtime/agy-bridge.mjs` 的 `redactDiagnostic`/`sanitizeLogText`）对齐 213-M 邮箱规则：尾随 `.`/`-` 句末标点不吞进域名、整封邮箱先于 ≥32 长秘密串启发式遮蔽（长本地部/长域名标签不得半遮为 `[redacted]@example.com`）、资产倍率 `icon@2x.webp` 与版本坐标 `left-pad@1.3.0-rc` 不误伤，先完整脱敏后截断。
- 验收场景与真实宿主契约：
  1. `shared/private-text-redaction.ts` 与 `tests/fixtures/path-redaction-vectors.json` 经 `sync-gates --apply --repos antigravity-accounts` 同步母版（292 条）；`node scripts/embed-runtime.mjs` 由同步后的共享 TS 重新生成 `runtime/private-text-redaction.mjs`（`stripTypeScriptTypes` 纯 JS），并把最新 `runtime/agy-bridge.mjs`/生成模块嵌入 `server/runtime-assets.generated.ts`；`node scripts/embed-runtime.mjs --check` PASS。`runtime/agy-bridge.mjs` 仅保留对生成共享模块的委托与 180/200 既有截断契约（不含本地邮箱补偿正则），注释记录 213-M 规则。
  2. `maskEmails`/`sanitizeLogText`/`sanitizeDisplayText` 对 `alice@example.com.`、`alice@example.com-`、`alice@example.com...`、`**alice@example.com.**`、反引号、中文紧邻、弯引号、`o'brien@example.com.`、`alice!@example.com.`、36/64 字本地部、40 字域名标签与数字域 `user@163.com.` 输出整封 `[email-redacted]` 且保留外部标点、幂等，绝不残留本地部/域名片段或 `[redacted]@` 半遮；`icon@2x.webp`/`sprite@3x.png`/`assets/icon@2x.png`/`left-pad@1.3.0-rc`/`mypkg@1.2.3-rc.1` 原样可读；`runtime/agy-bridge.mjs` 的 `redactDiagnostic` 以 `<email>`/`<redacted>`、`sanitizeLogText` 以 `<email>`/`[REDACTED]` 产生同等整封遮蔽，180/200 字上限跨边界扫描零残片。
  3. 注入真实 SDK client 的 `createSanitizedSdkLogger({maxLength:200})` 对 0..260 字前缀的 `Error(prefix+"alice@example.com.")` 扫描：每行 ≤200 字，任意截断边界零完整地址与零 local/domain 残片，普通长度含完整 `[邮箱已隐藏]` 占位。
  4. 新增 `tests/fix215a-ag-email-redaction.test.ts` 4 条：在旧生成 runtime 上 bridge 3 项红（`30-ag-red-old-runtime.log`），`embed-runtime` 重建后定向 4/4 绿（`34-ag-green-new-email.log`），`path-redaction-vectors` 292 条 bridge/显示/日志全量同源转绿；全套门禁见 `artifacts/self-check-204/fix-215a/`（不入 Git）。
- 验证级别：`auto`
- 自动化验证：
  - `tests/fix215a-ag-email-redaction.test.ts` :: `EMAIL-01 (215-A): AG maskEmails/sanitizeLogText/sanitizeDisplayText mask sentence-final/dash/ellipsis/Markdown/CJK and long-label emails whole`
  - `tests/fix215a-ag-email-redaction.test.ts` :: `EMAIL-01 (215-A): AG funnels keep semver package coordinates readable; 229-1/U2 masks asset multipliers whole`
  - `tests/fix215a-ag-email-redaction.test.ts` :: `EMAIL-01 (215-A): AG injected SDK logger redacts before its 200-char cap at every straddling boundary`
  - `tests/fix215a-ag-email-redaction.test.ts` :: `EMAIL-01 (215-A): AG runtime bridge caps stay 180/200 and keep trailing punctuation outside the masked span`

### REQ-19：派单 218-A 217-M 母版同步、runtime 重建、新邮箱形态回归与 AG-Z2-01 闸门回滚
- 状态：`active`
- 来源：用户原始指令（2026-12-24 派单 218-A，依据 `artifacts/self-check-204/final-zero-216-z2.md` Z2-SHARED-01/02/03 与 AG-Z2-01）。**未发版**：仅推 `origin dev`，不改 `main`、不打 tag、不改版本号（保持 `0.8.3`）。
- 原始需求：同步 217-M 共享脱敏母版（353 条向量）并重建所有 runtime 生成件；对 `alice@example.com-please`、`alice@example.中国`、`alice&bob@example.com`、`"alice ops"@example.com` 等新形态整封遮蔽且不误伤资产/版本号；切号首个事务写盘失败时不得把 broker 闸门永久留在 blocked，必须回滚到写盘前记录的 gate/allowed 状态并刷新 switch guard。
- 验收场景与真实宿主契约：
  1. `shared/private-text-redaction.ts` 与 `tests/fixtures/path-redaction-vectors.json`（353 条）经 `sync-gates --apply` 同步；`node scripts/embed-runtime.mjs` 重新生成 `runtime/private-text-redaction.mjs` 与 `server/runtime-assets.generated.ts`，`--check` PASS。`maskEmails`/`sanitizeLogText`/`sanitizeDisplayText`、生成的 runtime 模块与 `runtime/agy-bridge.mjs` 的 `redactDiagnostic`/`sanitizeLogText` 对连字符后缀（`-please`/`-oncall`/`-2fa`/`--retry`）、ASCII 二级域+IDN TLD（`alice@example.中国`、`alice@sub.例子.公司`）、CJK 紧邻、atext 标点（`& # / = ~ !`）与引号本地部整封遮为 `[email-redacted]`/`[邮箱已隐藏]`/`<email>` 并保留外部标点/词缀、幂等，`icon@2x.webp`/`left-pad@1.3.0-rc` 原样可读。
  2. `SwitchEngine.startSwitch` 在同步 `setGate(true)` 前通过注入的 live broker `getGate`（纯测试回落为镜像）记录原 `blocked`/`allowAgentIds`；首个 `#saveTx` 拒绝且未交接 job 时立即经同一 `setGate` 依赖回滚并刷新 switch guard。真实 `RuntimeBroker` 对抗回归：`state.update` 拒绝后 `broker.isBlocked() === false`、无 allow-list 残留、reservation 释放、账本仍为旧态、guard 刷新两次，恢复后重试仍能正常关闸；原本 blocked+allow-list 的前态被原样恢复。
- 验证级别：`auto`
- 自动化验证：
  - `tests/fix218a-ag-email-redaction.test.ts` :: `218-A (217-M master): AG every exit masks hyphen-suffix, ASCII+IDN, atext and quoted-string emails whole`
  - `tests/fix218a-ag-email-redaction.test.ts` :: `218-A (217-M master): generated runtime module carries the same 217-M email coverage`
  - `tests/fix218a-ag-email-redaction.test.ts` :: `229-1 master sync: AG repo fixtures carry all 560 vectors (217-M/220-M/224-M/228-M/229-1 groups)`
  - `tests/fix218a-ag-z2-01-gate-rollback.test.ts` :: `AG-Z2-01-R1: first startSwitch ledger write failure persists an idle released guard (real derive + writer) and can retry immediately`
  - `tests/fix218a-ag-z2-01-gate-rollback.test.ts` :: `AG-Z2-01: rollback restores a pre-existing closed gate and its allowedAgentIds snapshot`

### REQ-20：派单 220-A 阶段一 事务回滚释放后刷新 switch guard 与同类出口收口
- 状态：`active`
- 来源：用户原始指令（2026-12-24 派单 220-A 阶段一，依据 `artifacts/self-check-204/final-zero-219-z2.md` AG-Z2-01-R1）。**未发版**：仅改 dev 工作树，不提交/不推送，不改版本号（保持 `0.8.3`）。
- 原始需求：写盘失败回滚后 switch guard 必须反映“已释放”的最终状态：先恢复 broker，再释放 reservation，释放后触发一次 guard 刷新，保持单飞不变量；其他只释放 reservation 而不刷新的失败出口一并处理。真实 `deriveSwitchGuardState` 与 `SwitchGuardWriter` 落盘内容须为 `active:false`、`phase:"idle"`、`gateBlocked:false` 且可立即重试。
- 验收场景与真实宿主契约：
  1. `server/transaction.ts` `#releaseReservation(token)` 仅当 token 匹配时清空 reservation，并在清空后同步调用 `onChanged`，使生产 `index.server.ts` 的 `onChanged -> refreshSwitchGuard -> deriveSwitchGuardState/SwitchGuardWriter` 在 `inFlight=false` 的最终状态刷新；`startSwitch` 保持先 `#restoreGate(priorGate)` 恢复真实 broker 再于 `finally` 释放 reservation，成功交接 `#startJob` 的单飞不变量不变。
  2. `server/switch-guard.ts` `SwitchGuardWriter.update` 修复回退到上次已写状态（rollback -> idle）时被相同内容/非活动态节流丢弃的问题：仅当没有更新状态排队/在途（`#queuedContent === null`）才按上次已写内容节流，确保释放后 idle 快照排在 active 快照之后最终落盘。
  3. 回归 `tests/fix218a-ag-z2-01-gate-rollback.test.ts` 3 条使用真实 `RuntimeBroker` + 真实 `deriveSwitchGuardState` + 真实 `SwitchGuardWriter`：首个 `#saveTx` 拒绝后 flush 落盘断言 `active:false,phase:"idle",gateBlocked:false,allowedAgentIds:[],txId:null` 且与最终权威派生一致，并不经 tick 立即重试成功写入 draining；既有 blocked+allow-list 前态恢复后 guard 为 active/recovery/gateBlocked true 且保留 allow-list；仅释放 reservation 的 `retryRecovery` 校验失败与 `markSessionReloaded` 出口均落盘最终 idle。旧代码 2 条红（旧盘 active:true switching / 无刷新）→修后 3/3 绿。
- 验证级别：`auto`
- 自动化验证：
  - `tests/fix218a-ag-z2-01-gate-rollback.test.ts` :: `AG-Z2-01-R1: first startSwitch ledger write failure persists an idle released guard (real derive + writer) and can retry immediately`
  - `tests/fix218a-ag-z2-01-gate-rollback.test.ts` :: `AG-Z2-01: rollback restores a pre-existing closed gate and its allowedAgentIds snapshot`
  - `tests/fix218a-ag-z2-01-gate-rollback.test.ts` :: `AG-Z2-01-R1 sweep: every reservation-only exit refreshes the guard after release`

### REQ-21：派单 220-A 阶段二 220-M 共享脱敏母版同步、runtime 重建、444 向量与真实出口回归
- 状态：`active`
- 来源：用户原始指令（2026-12-24 派单 220-A 阶段二；母版 `private-text-redaction.ts` SHA-256 `f165b1e5…`、`path-redaction-vectors.json` SHA-256 `a711ddcb…` 共 444 条）。**未发版**：仅推 `origin dev`，不改 main/tag/版本号（保持 `0.8.3`）。
- 原始需求：同步 220-M 共享脱敏母版与 444 条向量，重建 `runtime/private-text-redaction.mjs` 与 `server/runtime-assets.generated.ts` 并通过 `embed-runtime --check`；真实生产出口 `maskEmails`/`sanitizeLogText`/`sanitizeDisplayText`、生成 runtime 模块与 `agy-bridge.mjs` 的 `redactDiagnostic`/`sanitizeLogText` 对五类 220-M 输入给出精确且幂等输出；旧 217-M 副本先红后同步转绿。
- 验收场景与真实宿主契约：
  1. `shared/private-text-redaction.ts`、`tests/fixtures/path-redaction-vectors.json`（444 条）经 `sync-gates --apply --repos antigravity-accounts` 同步；`node scripts/embed-runtime.mjs` 重建 `runtime/private-text-redaction.mjs` 与 `server/runtime-assets.generated.ts`，`node scripts/embed-runtime.mjs --check` 通过；历史 218-A 的 353 向量记录保留。
  2. 既有脱敏测试 `tests/fix218a-ag-email-redaction.test.ts` 补 220-M 组：服务器三出口（占位 `[email-redacted]`）、生成 runtime（`[邮箱已隐藏]`）与真实 bridge `redactDiagnostic`/`sanitizeLogText`（`<email>`）覆盖 `"alice@example.com"@example.org` → 占位、`user@[192.168.1.1]` → 占位、`alice@example.网站优化` → 占位+`优化`、`alice@example.mov` → 占位、`clip@2x.mov` 原样保留；逐出口精确输出与幂等、无地址片段泄漏。AG 既有公网 IPv4 打码（`server/error-log.ts` `maskPublicIps`，127.0.0.1 保留）在共享母版之后运行：对 6 条畸形/未闭合域字面量向量（`d220m-domain-literal-ipv4-octet-overflow`/`octet-256`/`five-octets`/`port`/`tag-unsupported`/`unclosed`）显示/日志出口按本仓更严策略把数字串遮为 `[ip-redacted]`；`tests/path-redaction-vectors.test.ts` 以与生产完全相同的表达式显式映射期望后仍逐条 mustContain/mustNotContain/幂等强断言（bridge 不经过 server IP 打码、保持母版 mustContain），444 向量 1776/1776 绿。
  3. 向量夹具当前计数断言与用例标题更新为 444（含全部 220-M 新向量）；旧 217-M 三文件副本上 220-M 新用例红（`"[email-redacted]"@example.org`），恢复 220-M 副本与生成件后绿。证据 `artifacts/self-check-204/fix-220a/stage2/`（不入 Git）。
- 验证级别：`auto`
- 自动化验证：
  - `tests/fix218a-ag-email-redaction.test.ts` :: `220-M regressions under the 560-vector 229-1 master: AG every exit masks quoted-@, domain-literal, Chinese-glued suffix and .mov/clip@2x.mov whole`
  - `tests/fix218a-ag-email-redaction.test.ts` :: `229-1 master sync: AG repo fixtures carry all 560 vectors (217-M/220-M/224-M/228-M/229-1 groups)`

### REQ-22：派单 224-A 阶段一 AG-02 成功落定先落盘后放闸与 AG-01 通知部分打码（阶段二由 REQ-23 收口）
- 状态：`active`
- 来源：用户原始指令（2026-12-24 派单 224-A 阶段一，依据 `artifacts/self-check-204/final-zero-224-z2.md` AG-01、AG-02）。**未发版**：仅改 dev 工作树，不提交/不推送/不安装/不重载插件，不改版本号（保持 `0.8.3`）。154-C 历史依据核查：`f1b394f` 的唯一落定函数只是把四处既有出口统一抽出，`git show f1b394f^:server/transaction.ts` 可见 `settleSuccess`、两处自动隔离与 `skipUnverifiedRecovery` 在 154-C 之前即为“先 `#deps.setGate(false)` 再 `await saveRecovery/#saveTx`”；154-C 报告 §9.2 仅记录该固定顺序，无“必须先放闸”的运行时依据；`initialize()` 对已持久化 `phase:"ready"` 的事务走收尾分支 `#setGate(false)` 并按事务编号幂等补写 `lastSwitch`，故 ready 已落盘而放闸前崩溃重启可正确放开。
- 原始需求：按派单 224-A 分两部分。**AG-02**：`#settleSwitchSuccess` 改为：确认当前事务 → 持久化 ready 成功 → 再次确认账本当前仍是这条 ready 事务 → 放开闸门 → 写成功事实 → 续跑。保存失败或返回 false 时闸门保持关闭（含已核验白名单原样保留），不得出现真实 broker 已放行而账本仍 recovery 的分裂态。READY-1 源码约束按新契约更新，并补手动跳过、自动恢复两条写盘失败用例。**AG-01 阶段一第 1 点**：通知保留可辨认的部分打码，不整封遮蔽。任何长度的本地部都要打码：长度 ≤5 只留首字符加 `***`；更长保持现有首 3 + `***` + 尾 2；域名保留。引号、EAI 等特殊本地部同样不得原样输出；域字面量不输出 IP。自由文本中的邮箱识别改用共享母版唯一扫描器并删除本地 `EMAIL_IN_TEXT` 属阶段二范围，已由 REQ-23 完成；阶段一仅完成第 1 点，当时未改共享母版及其副本/生成件/向量夹具。**229-1/U3 修订（2026-12-24）**：结构化账号字段仍由 `maskEmail` 部分打码（≤5 首字符+`***`、更长首3+`***`+尾2、普通域名保留、域字面量 `[域名已隐藏]`）；值班通知的自由文本详情改走新母版默认整段 `[邮箱已隐藏]`，删除旧 `emailPlaceholder` 回调，不再部分打码或保留域名；旧正向期望已更新，隐私 mustNotContain 断言不弱化。
- 验收场景与真实宿主契约：
  1. `server/transaction.ts` `#settleSwitchSuccess` 先构造唯一 `phase:"ready"` 的 `settled` 并 `await persist(settled)`（默认 `#saveTxIfCurrent`）；`if (!saved) return null;` 在任何放闸之前；保存成功后读取 `const current = this.transaction`，仅当 `!this.#disposed && current && current.id === settled.id && current.phase === "ready" && current.completedAt === settled.completedAt` 才直接 `this.#deps.setGate(false)`、同步 `#gateState` 镜像、`#notifySwitchSucceeded(settled)`、`#triggerResumes("all")`。保存抛错沿既有失败路径向上/由 `#handleJobFailure` 承接，闸门与白名单不变；保存返回 false（STALE 事务已替换）或放闸前复核失败直接放弃，不放闸、不写事实、不续跑。
  2. 新增 `tests/fix224a-ag-settle-gate-after-ready.test.ts` 两条使用真实 `SwitchEngine` + 真实 `StateStore` + 真实 `RuntimeBroker` + 真实 `SwitchGuardWriter`（与 `index.server.ts` 同型接线：`setGate -> broker.setGate + refreshSwitchGuard`、`onChanged -> refreshSwitchGuard`、`onSwitchSucceeded -> recordSuccessfulSwitch`），在 ready 落盘时注入 `ENOSPC` 异常：手动 `skipUnverifiedRecovery`（异常返回调用方）与 `maybeAutoRecover` 第二轮自动隔离（异常由 `#handleJobFailure` 转存 recovery）后，`broker.isBlocked()` 仍为 true、`allowedAgentIds()` 仍为恢复期已核验白名单 `["s1"]`、账本仍为原 id 的 recovery、无成功事实、零续跑发送，`writer.flush()` 后 `switch-guard.json` 为 `active:true, phase:"recovery", gateBlocked:true, allowedAgentIds:["s1"], txId=<原 id>` 且无 `lastSwitch`；手动跳过在磁盘恢复后重试成功才放闸、写事实并正常续跑。
  3. 既有 `tests/audit-145-ready-settlement.test.ts`：`154-C/READY-1` 源码约束按新契约改为断言 `await persist` 早于 `if (!saved) return null;` 早于放闸，且 `saved` 判定与 `setGate(false)` 之间含再次读取当前事务并校验 id/phase/completedAt 的复核，之后才是 `#notifySwitchSucceeded` 早于 `#triggerResumes("all")`；`154-C/FAIL-1`（自动恢复路径 ready 写失败）与 `154-C/STALE-1`（落定返回 false）在不删改既有断言语义的前提下新增闭闸断言 `gate.blocked === true` 且 `gate.allowed === ["s1"]`。旧代码上两条新回归、FAIL-1/STALE-1 新断言与 READY-1 均红，修复后连同既有 OUT/SAME/GUARD/RESTART 与 `fix218a-ag-z2-01-gate-rollback` 3 条共 14/14 绿。
  4. AG-01 阶段一（`server/notifications.ts`）`splitAddress` 正确定位本地部/域名分界：引号本地部从开头双引号起按反斜杠奇偶找到未转义闭合引号，仅当其后紧跟 `@` 时作为分界（内部 `@`、转义引号/反斜杠均留在本地部内）；其他形态取最后一个 `@`。`maskLocalPart` 以 Unicode 码点计数，长度 ≤5 返回首字符 + `***`，>5 返回首 3 + `***` + 尾 2；引号内容按同一规则打码并保留成对引号。`maskEmail` 对结构化单个账号地址输出“打码本地部 + @ + 原普通域名”，普通域名（含连字符后缀 `example.com-please` 与 IDN `example.中国`）保留；域名以 `[` 开头的域字面量（IPv4/IPv6）整体替换为 `[域名已隐藏]`，不输出任何 IP 字符；空/null/undefined 仍为 `未知账号`。
  5. 三个真实推送出口：`notifyAutoSwitchResult` 成功正文两个账号字段各经 `maskEmail` 一次；失败回退模板只对 `maskEmail(targetEmail)` 结果拼正文，不再把已部分打码的令牌送回 `maskEmails` 二次打码（修复首次转绿时暴露的 `bac***nt@…` 被当作新地址 `nt@…` 再掩成 `bac***n***@…`），显式 `detail` 自由文本才走 `maskEmails`；`notifyQuotaExhausted` 账号字段经 `maskEmail`。阶段一曾暂留本地 `EMAIL_IN_TEXT` 仅处理普通 ASCII 自由文本；阶段二已由 REQ-23 删除该正则与任何本地后处理，统一委托 224-M 共享母版唯一扫描器回调。
  6. 新增 `tests/fix224a-ag-notification-email-mask.test.ts` 7 条：直接 `maskEmail` 短/边界 5/长 6+/连字符后缀/IDN/孤立短标识；引号含空格、内部 `@`、转义引号、atext `& !`、EAI 中文、emoji 代理对、长 EAI 均不得原样输出且域名可读；IPv4/IPv6 域字面量输出 `a***@[域名已隐藏]`/`b***@[域名已隐藏]` 零数字零 IP；真实 `AccountNotifier` 成功/失败（显式 detail 与无 detail 回退）/额度耗尽推送正文逐形态零本地部与 IP 明文、短 ASCII 自由文本按首字符 + `***` 打码。`tests/notifications.test.ts` 因契约变化逐条更新短本地部既有期望（`a@b.cc -> a***@b.cc`、`one@example.test -> o***@example.test`、`x.y@example.test. -> x***@example.test.`、`other@example.test -> o***@example.test`），长本地部 `fir***ag@…`/`two***me@…`/`lon***me@…`/`bac***nt@…` 断言全部保持。旧 `notifications.ts` 上新测试与更新后的既有测试红，修复后 16/16 绿。
- 验证级别：`auto`
- 自动化验证：
  - `tests/fix224a-ag-settle-gate-after-ready.test.ts` :: `224-A/AG-02 manual skip: ENOSPC on the ready write keeps the real broker gate closed with its allow-list, then a healthy retry settles`
  - `tests/fix224a-ag-settle-gate-after-ready.test.ts` :: `224-A/AG-02 automatic recovery: ENOSPC on the auto-isolation ready write keeps the real broker gate closed, ledger recovery and guard consistent`
  - `tests/audit-145-ready-settlement.test.ts` :: `154-C/FAIL-1 ready 持久化失败：不写切号事实、不触发续跑、事务留在恢复态`
  - `tests/audit-145-ready-settlement.test.ts` :: `154-C/STALE-1 事务已被替换：放弃 ready 写入，不覆盖新事务、不写事实、不触发续跑`
  - `tests/fix229-ag-commit-retry.test.ts` :: `R2-3 第二类耗尽→第三类持续重试：落定提交失败超过 30 s 后磁盘恢复，先提交 recovery 并重新核验当前账号，不直接宣布完成`
  - `tests/fix224a-ag-notification-email-mask.test.ts` :: `224-A/AG-01(1) maskEmail: local parts of every length are masked; ≤5 keeps first character + ***, longer keeps the existing 3+2 shape, domain preserved`
  - `tests/fix224a-ag-notification-email-mask.test.ts` :: `224-A/AG-01(1) maskEmail: quoted, escaped, atext and EAI local parts never come back verbatim; domains stay readable`
  - `tests/fix224a-ag-notification-email-mask.test.ts` :: `224-A/AG-01(1) maskEmail: domain literals never expose IPv4/IPv6 content`
  - `tests/fix224a-ag-notification-email-mask.test.ts` :: `224-A/AG-01(1) AccountNotifier success push: short, quoted, EAI and domain-literal accounts stay partially recognizable with zero clear local part or IP`
  - `tests/fix224a-ag-notification-email-mask.test.ts` :: `224-A/AG-01(1) AccountNotifier quota push: short and literal accounts keep a masked local part and never expose the raw address`
  - `tests/fix224a-ag-notification-email-mask.test.ts` :: `224-A/AG-01(1) AccountNotifier failure push: explicit detail whole-masks free text (229-1/U3) and the fallback detail masks the settled target; no account local part stays in clear`
  - `tests/fix224a-ag-notification-email-mask.test.ts` :: `224-A/AG-01(1) maskEmails free text whole-masks every address (229-1/U3) while structured maskEmail stays partial`
  - `tests/notifications.test.ts` :: `v0.7.1: maskEmails masks every address in free text and leaves the rest alone`
  - `tests/notifications.test.ts` :: `v0.7.1: a failure detail naming accounts in clear never reaches the push body unmasked`

### REQ-23：派单 224-A 阶段二 224-M 母版同步（475 向量）、AG-01 回调接入与 AG-02 取消落定先落盘后放闸
- 状态：`active`
- 来源：用户原始指令（2026-12-24 派单 224-A 阶段二，承接阶段一验收与主控对 224-M 母版安全契约的最终裁决）。**未发版**：仅提交并推送 `origin dev`，不改 main/tag/版本号（保持 `0.8.3`），不安装/重载插件。
- 原始需求：只操作 agent-evolver 与 antigravity-accounts；精准执行 `node scripts/sync-gates.mjs --apply --repos agent-evolver,antigravity-accounts` 同步 224-M 母版（不得全局 apply、不改顶层 `scripts/`），AG 重新生成嵌入 runtime 并 `embed-runtime --check`；AG-01 阶段二删除本地 `EMAIL_IN_TEXT`，`maskEmails` 改用母版唯一扫描器并传 `emailPlaceholder: (address) => maskEmail(address)`，保持结构化账号字段只走 `maskEmail` 一次；按主控口径不改母版——回调输出照常经过长密钥与截断，超长本地部/多标签短标签域名完整保留，单标签连续 ≥32 字符按安全契约输出 `[REDACTED]`。AG-02 同类根因收口：`#abortByUserCancel` 与 `#abortSoftSwitch` 先持久化 `canceled` 并确认保存成功、未销毁、当前账本仍是该 canceled 事务，再 `this.#setGate(false)` 与 `this.#triggerResumes("all")`，写盘失败保持原闸门不提前放开。两仓经 suite-lock 跑全套门禁全绿后普通提交并推送 `origin dev`。
- 验收场景与真实宿主契约：
  1. 母版同步：`sync-gates.mjs --apply --repos agent-evolver,antigravity-accounts` exit 0，只写入两仓；两仓 `shared/private-text-redaction.ts`（AE 为 `paseo-plugin/shared/`）与 `tests/fixtures/path-redaction-vectors.json` 更新为 224-M（475 条）；AG `npm run generate:runtime` 重建 `runtime/private-text-redaction.mjs` 与 `server/runtime-assets.generated.ts` 且 `node scripts/embed-runtime.mjs --check` PASS；`node scripts/sync-gates.mjs --check --repos agent-evolver,antigravity-accounts` 0 violations。
  2. AG-01 阶段二实现：`server/notifications.ts` 不再含 `EMAIL_IN_TEXT` 或任何本地邮箱替换后处理；`maskEmails(text)` 为 `redactPrivateText(String(text ?? ""), { mode:"all", redactEmails:true, emailPlaceholder:(address) => maskEmail(address) })`。成功正文 prior/target、额度正文 email、失败无 detail 回退 target 仍只经 `maskEmail` 一次；仅显式失败 `detail` 走 `maskEmails` 母版回调，不出现二次打码。
  3. AG-01 阶段二行为与先红后绿：新增 `tests/fix224a-ag-free-text-callback.test.ts` 8 条，覆盖短本地部/标点、引号含空格/内部 `@`/转义引号、atext `& !`、EAI 中文与 IDN、混写 `vermögensberater`、版本形态前缀真实域名 `v1.2.3-rc.example.com`（真实地址整封回调、裸版本串保留）、IPv4/IPv6 域字面量零 IP、超长本地部 32/40/64 与引号 40 均保留 `aaa***aa@…`/`"aaa***aa"@…`、多标签总长 ≥32 且各标签 <32 完整保留、单标签 31 保留而 32/40 与连字符长 run 按母版契约 `a***@[REDACTED].example.com`、长本地+长标签仅域名段 `[REDACTED]`、真实 `AccountNotifier` 显式失败 detail 混合形态端到端、源码接线无本地正则。旧阶段一实现上该文件 + 阶段一通知测试 + 既有通知测试共 24 条：**17 pass / 7 fail**；切换 224-M 母版回调后曾 24/24 pass。**229-1/U3 再次修订（2026-12-24）**：新母版邮箱默认整段遮蔽并忽略回调；`maskEmails` 删除 `emailPlaceholder:(address)=>maskEmail(address)`，自由文本详情输出 `[邮箱已隐藏]`，旧“部分打码/长标签保留/资源倍率可读”正向期望按新母版实际输出更新，结构化 `maskEmail` 与全部隐私反断言保留。
  4. AG-02 取消落定收口：`server/transaction.ts` 新增 `#settleCanceled(tx, detail)`，构造 `{...tx, phase:"canceled", retryable:false, detail, completedAt:this.#now()}` 后 `await #saveTxIfCurrent(canceled, tx.id)`；仅返回 true 后再次读取 `this.transaction`，确认 `!this.#disposed && current && current.id === canceled.id && current.phase === "canceled" && current.completedAt === canceled.completedAt` 才 `this.#setGate(false)` 与 `this.#triggerResumes("all")`。`#abortByUserCancel` 与 `#abortSoftSwitch` 统一委托该函数，分别沿用 `"已取消切换。"` 与传入 detail。写盘抛错（ENOSPC 等）或返回 false/复核失败时均不提前放闸、不续跑，异常交既有路径（自动路径 `#handleJobFailure` 保存 recovery）。
  5. AG-02 取消先红后绿：`tests/fix224a-ag-settle-gate-after-ready.test.ts` 新增 `interceptPhaseWrites` 对 canceled 写入注入 ENOSPC 的两条真实 `SwitchEngine`+`StateStore`+`RuntimeBroker`+`SwitchGuardWriter` 回归：用户 `cancelWaiting()` 触发 `#abortByUserCancel`；运行中会话触发 softSwitch `#abortSoftSwitch`。旧代码两条均红（先 `#setGate(false)` 后写盘失败，真实 `broker.isBlocked()` 为 false）；修复后两条绿：写入各命中 1 次，账本落既有失败恢复 `phase:"recovery"` 同原 id，`broker.isBlocked()===true`、`allowedAgentIds()===[]`、无成功事实、零续跑发送，`writer.flush()` 后守卫 `active:true, phase:"recovery", gateBlocked:true, allowedAgentIds:[], txId=原 id, lastSwitch:undefined`。与既有阶段一 AG-02 两条、`audit-145-ready-settlement` 9 条、`fix218a-ag-z2-01-gate-rollback` 3 条、完整 `transaction.test.ts` 合并定向 **90/90 pass**（既有正常取消/软切放弃落 canceled 后闸门释放的断言全部保持）。
  6. 母版同步后的既有测试维护：`tests/fix218a-ag-email-redaction.test.ts` 向量夹具计数断言 444→475 并验证 217-M/220-M/224-M 组共存；`220-M` 出口回归在 224-M 母版下仍全部精确通过（标题注明 475 向量母版）；`tests/error-log-funnel-wiring.test.ts` 的接线断言更新为“通知走共享母版 `redactEmails:true` + 每地址回调、无 `EMAIL_IN_TEXT`”，不再要求旧 `redactEmails:false`。`tests/path-redaction-vectors.test.ts` 全量 475 条经显示/日志/bridge/runtime 各出口通过，AG runtime 重建后 `runtime-assets.test.ts` 绿。
- 验证级别：`auto`
- 自动化验证：
  - `tests/fix224a-ag-free-text-callback.test.ts` :: `229-1/U3 free text via master whole-mask: short locals and sentence punctuation`
  - `tests/fix224a-ag-free-text-callback.test.ts` :: `229-1/U3 free text via master whole-mask: quoted local with space, internal @ and escaped quote; atext punctuation`
  - `tests/fix224a-ag-free-text-callback.test.ts` :: `229-1/U3 free text via master whole-mask: EAI, mixed-script IDN and version-prefixed real domains`
  - `tests/fix224a-ag-free-text-callback.test.ts` :: `229-1/U3 free text via master whole-mask: IPv4/IPv6 domain literals never expose an IP`
  - `tests/fix224a-ag-free-text-callback.test.ts` :: `229-1/U3 free text via master whole-mask: long locals and multi-label domains all masked whole (no local/domain fragments)`
  - `tests/fix224a-ag-free-text-callback.test.ts` :: `229-1/U3 free text via master whole-mask: single contiguous long domain-label run is swallowed with the address`
  - `tests/fix224a-ag-free-text-callback.test.ts` :: `229-1/U3 real AccountNotifier failure push: explicit detail free text is whole-masked; structured fields stay partial via maskEmail`
  - `tests/fix224a-ag-free-text-callback.test.ts` :: `229-1/U3 wiring: local EMAIL_IN_TEXT deleted and maskEmails delegates wholly to redactPrivateText default whole-mask (no callback)`
  - `tests/fix224a-ag-settle-gate-after-ready.test.ts` :: `224-A/AG-02 cancellation: ENOSPC on the user-cancel canceled write keeps the real broker gate closed and never resumes`
  - `tests/fix224a-ag-settle-gate-after-ready.test.ts` :: `224-A/AG-02 cancellation: ENOSPC on the soft-switch abort canceled write keeps the real broker gate closed and never resumes`
  - `tests/fix218a-ag-email-redaction.test.ts` :: `229-1 master sync: AG repo fixtures carry all 560 vectors (217-M/220-M/224-M/228-M/229-1 groups)`
  - `tests/fix218a-ag-email-redaction.test.ts` :: `220-M regressions under the 560-vector 229-1 master: AG every exit masks quoted-@, domain-literal, Chinese-glued suffix and .mov/clip@2x.mov whole`
  - `tests/error-log-funnel-wiring.test.ts` :: `AG-R1 wiring: the funnel redacts home paths and the bridge carries the same rule`

### REQ-24：派单 228-A 阶段一 SwitchGuardWriter 入队 ticket 与回退 P 不被吞（AG-1）
- 状态：`active`
- 来源：用户原始指令（2026-12-24 派单 228-A 阶段一，依据 `artifacts/self-check-204/final-zero-227-z2.md` AG-1）。**阶段一当时未发版、未提交、未推送**：仅改 `antigravity-accounts` 工作树（已随阶段二合并普通提交并推送 `origin dev`、仍保持 0.8.3，见 REQ-25），阶段一不改版本号/main/tag、不安装或重载插件、不改共享母版/runtime/向量夹具。
- 原始需求：切号期间快速连续状态变化与磁盘瞬时故障叠加时，`SwitchGuardWriter` 必须按入队顺序把最后一次合法状态最终落盘；首写失败后回退到上一已写态 P（如 idle 释放态）的更新绝不能被心跳/空闲节流丢弃，从而让过期的 `active:true` 快照留在磁盘误导下游目标引擎。220-A 的“有排队就不节流”意图须真正闭合，不能靠单个内容字符串误判在途归属。
- 验收场景与真实宿主契约：
  1. **根因**：`server/switch-guard.ts` 旧实现 `#queuedContent` 只存最新内容字符串，`finally` 以 `#queuedContent === content` 清空。上一已写 P；快速 `update(A)→update(B)→update(A)` 入队 `[A1(在途),B,A2]`。A1 因 ENOSPC/EPERM 失败后 `finally` 见 `#queuedContent===A`（实为 A2 设置）误清为 null，但 B、A2 仍排队；此时引擎回滚到 P 调 `update(P)`：`P===#lastWrittenContent`、`#queuedContent===null`、非活动态无心跳需求 → 被节流直接 return。随后 B、A2 成功写入，磁盘最终为过期 active draining，下游会把已释放切号误判为进行中。
  2. **修法**：类新增单调递增 `#latestTicket`；每次真正入队（通过节流与同内容合并判断后）分配 `const ticket = ++this.#latestTicket` 并设置 `#queuedContent = content`；`finally` 仅当 `ticket === this.#latestTicket` 才清 `#queuedContent = null`。这样只要最新入队的写入仍在途/排队，`#queuedContent !== null` 持续成立，节流条件 `content === #lastWrittenContent && #queuedContent === null && ...` 绝不吞掉回退 P；最早失败的同内容 A1（旧 ticket）不再误清新状态占位。连续相同最新内容仍合并、同内容心跳节流、失败 warn 节流、dispose 释放态等既有契约不变。
  3. **真实 writer 先红后绿**：新增 `tests/fix228a-ag-switch-guard-ticket.test.ts` 使用真实 `SwitchGuardWriter` 与注入 `renameFn`：先成功落盘 P（idle）并记录基线字节；首写 A（draining allowed ["s1"]）在 rename 阶段被闸门挂起，期间连续 `update(B=draining allowed ["s2"])`、`update(A)`；放行首写后注入真实 `ENOSPC` 失败，lane 进入 B 的 rename 时再次挂起并调用 `update(P)` 回退；放行后 `flush()`。断言尝试序列为 `idle, draining:["s1"], draining:["s2"], draining:["s1"], idle`（旧代码缺最后一次 rollback P），最终磁盘 `active:false, phase:"idle", gateBlocked:false, allowedAgentIds:[], pendingResumeAgentIds:[], txId:null, quotaWaiting:false` 且与初始 P 基线逐字节一致（旧代码最终为过期 active A），失败 warn 恰 1 条非致命。旧代码在尝试序列与最终态断言上失败（红）→修复后绿；既有 `r37-switch-guard`、`fix224a-ag-settle-gate-after-ready`、`audit-145-ready-settlement`、`active-poll-guard` 全部保持通过。
  4. **边界**：真实生产环境“首写最终失败 + 队列尾部内容回 A + 引擎在队列排空前回退 P”同时出现的频率仍待线上日志观测（writer 层确定性合法调用序列已实测）；本轮未在真实故障磁盘上注入 ENOSPC，只以注入 `renameFn` 抛出合成 ENOSPC 并保留真实临时目录/tmp 文件流转验证。证据 `artifacts/self-check-204/fix-228a/`（不入 Git）。
- 验证级别：`auto`
- 自动化验证：
  - `tests/fix228a-ag-switch-guard-ticket.test.ts` :: `228-A AG-1 → W2a: first write ENOSPC while B/A arrive, rollback P before release -> only latest P is ever written after failure`
  - `tests/r37-switch-guard.test.ts` :: `R37-G2: 并发更新序列化保序；相同内容按心跳节流，状态变更与超节流心跳立即落盘`
  - `tests/r37-switch-guard.test.ts` :: `R37-G3: 写盘失败降级为脱敏 warn 且不抛出，后续写入恢复`

### REQ-25：派单 228-A 阶段二 228-M 母版精准同步（487 向量）、runtime 重建与 SDK 诊断日志默认 `pathMode:"all"` 端到端回归
- 状态：`active`
- 来源：用户原始指令（2026-12-24 派单 228-A 阶段二，承接主控阶段一审 diff 验收；228-M 已在顶层 `scripts/` 落盘并通过 8/8 套母版自测）。**未发版**：仅提交并推送 `origin dev`，不改版本号（保持 `0.8.3`）、不改 main/tag、不安装或重载插件、不改顶层 `scripts/` 或其他 8 仓。
- 原始需求：仅精准同步 `agent-evolver` 与 `antigravity-accounts` 两仓的 228-M 共享母版（PEM 私钥整块脱敏 + 487 条向量 + `local-daemon-connection` 的 SDK 诊断日志默认 `pathMode:"all"`）并重建 AG 嵌入 runtime；按 487 条更新本仓硬编码向量计数/标题；用真实 `createSanitizedSdkLogger` 补齐默认 `pathMode:"all"` 隐藏非主目录绝对路径（`/etc`、`C:\ProgramData`、`D:\...`、`\\fileserver\...`）与合成 PEM 私钥整块（闭合含 `<32` 字末行、未闭合截断）回归，保持显式 `pathMode:"home"` 与 `redactAndCapLog(value,maxLen?,homeDir?)` 旧签名/默认 `"home"` 不变；同步文档、全套门禁全绿后普通提交推送 `origin dev`。
- 验收场景与真实宿主契约：
  1. **精准同步与重建**：在 `paseo-plugins-repos` 仅执行 `node scripts/sync-gates.mjs --apply --repos agent-evolver,antigravity-accounts`（exit 0，`apply complete: 2 repo(s)`，无全局 `--apply`）。AG `shared/private-text-redaction.ts` 与顶层 228-M 模板同 SHA-256 `13a1fb2628dffe8560e439c0331f41fac309b2d61801c3f612d5d7a80b76587e`（103810B）；`tests/fixtures/path-redaction-vectors.json` 与模板同 SHA-256 `a494b1f3b19b2a2e1f578bc606237b9482c13d98a497c1cb6b6255358661255a`（133830B，原 475 条保留+追加 12 条 `d228m-*` 共 487 条）；`server/local-daemon-connection.ts` 与模板同 SHA-256 `c779a7e20c00c7bd9b59f1c09259a84ff4f0a5e669f47e98c0c6619fff747cf8`（48854B）。`npm run generate:runtime` exit 0 重建 `runtime/private-text-redaction.mjs` 与 `server/runtime-assets.generated.ts`，`node scripts/embed-runtime.mjs --check` exit 0。顶层 `scripts/` 与其他 8 仓未触碰。
  2. **SDK 诊断日志默认 `pathMode:"all"`（ASC-2 端到端）**：新增 `tests/fix228a-ag-sdk-logger-228m.test.ts` 3 条调用真实 `createSanitizedSdkLogger({homeDir:"C:\\Users\\alice",sink,now})` 并省略 `pathMode`：① Error.message 与顶层 msg 中的非主目录绝对路径全部隐藏——`open /etc/acme/ledger.db failed`→`open [路径已隐藏]`、`open C:\ProgramData\Paseo\secret failed`→`open [路径已隐藏]`、`project at D:\CorpSecrets\acme\keys\prod.json missing`→`project at [路径已隐藏]`、`share \\fileserver\finance\2026\budget.xlsx missing`→`share [路径已隐藏]`、顶层 `write /opt/corp/config.env failed`→`write [路径已隐藏]`；主目录 `home C:\Users\alice\notes.txt missing`→`home ~`；逐条断言输出无原路径/目录/文件片段、每行 ≤800、5+1 条均首条即发且零 suppressed；② 显式 `pathMode:"home"` 仍保留 `/etc/acme/ledger.db` 旧诊断可读性，直接导出 `redactAndCapLog("open /etc/acme/ledger.db failed")` 默认行为仍原样返回，证明旧 API 签名/行为未破；③ 默认 `"all"` 下四形态合成 PEM：Error.message 内闭合块（含 12 字 `<32` 末行 `LU07IE5PVCA=`，前后有 `key dump follow … tail`）→`key dump follow <REDACTED> tail`；非敏感对象值 `{detail: PEM}`→`{"detail":"<REDACTED>"}`；未闭合截断块错误→`upload interrupted: <REDACTED>`；顶层 msg 字符串内闭合块→`top-level <REDACTED> tail`。每行均仅 1 个 `<REDACTED>`、零 `-----BEGIN/END`/`PRIVATE KEY`/base64 体行/`LU07IE5PVCA=` 末行泄漏、≤800 字。全部夹具为合成 base64 文本；初始新测试因对路径后英文尾词保留范围预期过宽先红 1 条，按母版真实“路径段连同尾部英文词一并遮蔽”口径收紧为精确占位后 3/3 绿，未改任何产品代码或放宽隐私断言。
  3. **既有硬编码 475 条维护（逐条说明、只改计数/标题/注释）**：`tests/fix218a-ag-email-redaction.test.ts` 顶部注释补 `487 at 228-M`；母版同步用例标题 `224-M master sync: AG repo fixtures carry all 475 vectors (217-M/220-M/224-M groups)` 更新为 `229-1 master sync: AG repo fixtures carry all 560 vectors (217-M/220-M/224-M/228-M/229-1 groups)`，`vectors.length` 断言 `475→487` 且消息改为 228-M、`new Set(ids).size` 唯一性断言 `475→487`；220-M 出口回归标题 `475-vector 224-M master→487-vector 228-M master`（跨六出口精确输出/幂等/零泄漏断言原样保留）。`REQUIREMENTS.md` 中全部 active 绑定字符串同步为 487/228-M，REQ-23 历史 475 记录保持历史。其余测试无硬编码 475；`tests/fix228a-ag-switch-guard-ticket.test.ts` 阶段一 AG-1 回归保持通过。
  4. **487 向量在 AG bridge 出口的既有折叠/截断契约适配**：全量实跑首轮 `tests/path-redaction-vectors.test.ts` 对 228-M 新增的 3 条多行负/正向量在 `bridge redactDiagnostic 显示级 + sanitizeLogText 日志级` 失败（2672 tests / 2667 pass / 3 fail）：`d228m-pem-rsa-private-key-crlf` 期望保留 CRLF、`d228m-pem-certificate-preserved` 与 `d228m-pem-public-keys-preserved` 期望保留多行证书/公钥原文；而 AG bridge 自 144-A 起的既有契约明确“先共享脱敏，再将折行/空白折叠为单行，`redactDiagnostic` 硬截 180 字无省略号、`sanitizeLogText` 超 200 字截 200 加 `…`”，故实际输出为单行（公钥负对照未截断全文 390 字，180 字上限只容纳第一块完整公钥与第二块前缀）。未改生产 bridge 契约、未改向量、未删除断言：`assertPreservedUnderBridgeCap` 以同一权威 `runtime/private-text-redaction.mjs` 按 bridge 完全相同选项（`redactDiagnostic`: mode all/<redacted>/~；`sanitizeLogText`: mode home/[REDACTED]/~）计算未截断折叠脱敏全文，断言实际 bridge 输出逐字等于该全文的文档化截断；每条 `mustContain` 必须在未截断全文命中，凡落在 180/200 字上限内的期望仍须原样出现在实际截断输出中；`mustNotContain` 禁用词与幂等断言原样保留。修正测试 oracle 后定向 `path-redaction-vectors.test.ts` **1948/1948 pass**（`stage2-green-ag-path-vectors-487.log`）；随后按主控调整撤销排队的最终全量 `228a-stage2-ag-full-r2`（只结束本单自建进程树），故 AG 全量未在最终内容上跑完，留待 229 重写/发版前必跑；最终定向门禁与受影响测试（含该向量全文件、SDK logger、AG-1、邮件脱敏、SDK client、local-daemon 等）全部 0 失败，见阶段二报告。
  5. **文档与边界**：同步本文件（新增 REQ-25、顶部现时态、绑定更新）、`OVERVIEW.md`（新增 228-A 阶段二段，说明 228-M 同步、SDK 日志默认全路径隐藏与 PEM 整块生效、AG-1 ticket 保持）、`CHANGELOG.md` Unreleased（新增阶段二条目）。未验证项：真实生产磁盘 ENOSPC 故障窗口频率仍待观测（AG-1 以注入 renameFn 合成验证）；真实 iOS/Android 物理软键盘等真机专属项由 AE-R4 记录；证据 `artifacts/self-check-204/fix-228a/`（不入 Git）。
- 验证级别：`auto`
- 自动化验证：
  - `tests/fix228a-ag-sdk-logger-228m.test.ts` :: `228-A stage2 AG/ASC-2: default SDK logger hides non-home absolute paths (POSIX /etc, Windows ProgramData, custom drive, UNC) and keeps home as ~`
  - `tests/fix228a-ag-sdk-logger-228m.test.ts` :: `228-A stage2 AG/ASC-2: explicit pathMode home and direct redactAndCapLog keep legacy diagnostics readable`
  - `tests/fix228a-ag-sdk-logger-228m.test.ts` :: `228-A stage2 AG/ASC-2: default SDK logger masks closed (short <32-char tail) and unclosed synthetic PEM blocks everywhere`
  - `tests/fix218a-ag-email-redaction.test.ts` :: `229-1 master sync: AG repo fixtures carry all 560 vectors (217-M/220-M/224-M/228-M/229-1 groups)`
  - `tests/fix218a-ag-email-redaction.test.ts` :: `220-M regressions under the 560-vector 229-1 master: AG every exit masks quoted-@, domain-literal, Chinese-glued suffix and .mov/clip@2x.mov whole`
  - `tests/fix228a-ag-switch-guard-ticket.test.ts` :: `228-A AG-1 → W2a: first write ENOSPC while B/A arrive, rollback P before release -> only latest P is ever written after failure`

### REQ-26：229-3 接入单一提交入口、三类提交重试与启动账本策略（r3 审核收口）
- 状态：`active`
- 来源：用户 229-3 接入交接与 `redesign-229/review-229-3-r3.md`（工作树交付，不提交/不推送/不发版/不重载插件/不触真实凭据）。
- 原始需求：按 `design-229-3.md` r2 接入 AG：`StateStore.commitTransaction` 单一提交入口与错误分类；`#commitTx` 三类重试（3s/30s/持续）、取消打断与易失 `persistenceNotice`；`gateOf/projectGuard` 纯投影 + `SwitchPublisher` 唯一发布者 + `SwitchGuardWriter` 最新期望对齐器（共享 `sanitizeLogText`）；启动 fail-closed 与缺失/损坏备份重置/暂不可读 30s 降级后台重读策略；快照易失提示字段与客户端横幅渲染、脱敏；旧源码顺序/双轨断言删除并由行为断言覆盖；共享脱敏母版同步留待主控另行通知。
- 验收场景与真实宿主契约：
    1. r2-1 第一类 3s 边界/无自动续跑；r2-2 `cancelWaiting` 打断第二类等待转 `SettledCanceled`；r2-3 第二类耗尽→第三类持续重试→恢复后重新核验不直接 ready；r2-4 程序/数据错误不重试；r2-5 重试 apply 重算不重复追加 pendingResumes。
    2. r3-2 漏置 `startupCredential="target"` 时 recovery 白名单绝不放行；r3-3 `applyGate` 抛错仍更新守卫并重试闸门；启动损坏备份重置字节保留且告警脱敏。
    3. 暂不可读降级重开闸后后台重读恢复未完成账本重新关闸：仅拦新消息，不调用 close/cancel/reload 打断在飞回合。
- 验证级别：`auto`（定向测试/typecheck/build:check/ui-structure/log-sanitize/docs；全量 suite 与 verify:ui 留待发版前；真实插件/凭据/母版同步未执行）
- 自动化验证：
    - `tests/fix229-ag-guard-projection.test.ts` :: `229-3/P1 gateOf 相位全表：draining/switching 无白名单；reloading 保留；recovery 需信任务目标且未排除；终态/无事务开闸`
    - `tests/fix229-ag-state-ledger.test.ts` :: `229-3/state U3 损坏：先原子备份原始字节（0600）再重置为空账本并告警；告警不含原文/邮箱`
    - `tests/fix229-ag-guard-writer.test.ts` :: `W2/AG-1（U6 行为回归）首写 ENOSPC + 排队 B/A + 回退 P：只写最新期望，终态 P，无过期 active`
    - `tests/fix229-ag-commit-retry.test.ts` :: `R2-4 账本数据校验失败/apply 抛错：立即 program-error 不重试、不发布、不进入退避；日志脱敏；释放锁`
    - `tests/fix229-ag-publisher.test.ts` :: `229-3/r3-2 漏置 startupCredential：默认 unknown 时 recovery 即使有 verified outcomes 也绝不放行白名单；target 才放行`
    - `tests/fix229-ag-startup-gate.test.ts` :: `229-3/S1 启动先关闸：RuntimeBroker 构造即 blocked；账本缺失按无事务处理后开闸并发布 idle 守卫`
### REQ-27：派单 229-1 AG 接入最终脱敏母版（70c3f6ab… / 560 向量 / 声明式网络脱敏 / U3 整段邮箱 / maxLength 安全截断）
- 状态：`active`
- 来源：用户 2026-12-24 放行「同步最终 229-1 脱敏母版 + 接入 AG 声明式网络脱敏 + 推送 origin/dev」与 `redesign-229/impl-229-1/IMPLEMENTATION-229-1.md` §5/§6。
- 原始需求：在 `paseo-plugins-repos` 仅执行 `node scripts/sync-gates.mjs --apply --repos antigravity-accounts` 精准同步最终母版 `70c3f6ab…`、共享 560 条向量与同步门禁副本（不动顶层 scripts/其他仓库）；AG `server/error-log.ts` 删除本地 `maskPublicIps` 及两处后处理，`sanitizeLogText`（显式 home 保留）与 `sanitizeDisplayText` 声明 `network:{ipv4:"all",preserveLoopback:true,ipv4Placeholder:"[ip-redacted]"}`，`maskEmails` 不声明；`server/notifications.ts` 结构化 `maskEmail` 部分打码保留，自由文本 `maskEmails` 删除回调改用新母版默认 `[邮箱已隐藏]` 整段；母版外手工 `.slice` 截断迁入母版 `maxLength`（bridge 180/200、error-log readErrorLogTail 400、switch-guard 200、通知 500 及日志安全摘要 200/300 等；marker 计入上限，安全回退不切占位/P2）；`npm run generate:runtime` 重建 `runtime/private-text-redaction.mjs` 与 `server/runtime-assets.generated.ts` 且 `embed-runtime --check` PASS；更新受影响脱敏回归与 487→560 计数，严禁删减/弱化隐私 mustNotContain；版本保持 `0.8.3`，不发版、不改 main/tag、不安装重载插件；普通提交推送 `origin/dev` 并回读一致。
- 验收场景与真实宿主契约：
  1. 母版/向量同步：`shared/private-text-redaction.ts` 与 `tests/fixtures/path-redaction-vectors.json`（560 条唯一 ID，487 旧 + d229-* 新）由精准 sync-gates 写入；AG 仅本仓写入；runtime 生成件同源重建且 `--check` PASS。
  2. AG 声明式网络与截断：日志级/显示级遮合法 0–255 IPv4 all、精确保留 127.0.0.1、不误遮 `v1.2.3.4`/非法 `999.1.1.1`；bridge 不声明网络且仅由母版 maxLength 安全截断；所有脱敏后不再手工 `.slice` 切脱敏结果；母版直接契约逐条核验 560 条 `expectedOutput`+mustNotContain+mustContain+幂等，AG 显示/日志/bridge 真实出口对适用向量按本仓占位映射与精确 oracle 验收。
  3. 自由文本整段/结构化部分：`notifications.maskEmails` 对英文/引号含空格内部@/转义/atext/EAI/IDN/域字面量/超长本地部/多标签域名均输出 `[邮箱已隐藏]`，旧回调与部分打码正向期望更新；成功推送与额度耗尽中的 priorEmail/targetEmail/email 仍为 `maskEmail` 部分打码；所有原隐私 mustNotContain 断言保留并加强。
  4. **四条已知边界（主控独立对抗确认旧新版均漏，本轮明确不扩改、仅记待办，不声称覆盖）**：① `alice%40example.com`（百分号编码本地部）；② 全角 `＠` 地址；③ RFC 5322 CFWS 注释地址 `alice(comment)@example.com`；④ `alice@10.0.0`（非点分四段/非标准版本域尾）。另保留 U8 空白分隔 `@`（`alice @example.com`/`alice@ example.com`）不覆盖、中文正文直接粘连随地址一起遮蔽、反引号仅右停止非对称等母版契约边界；不得把新母版当作覆盖以上四类的证明，若后续批准扩展应单开派单并同步测试/文档。
- 验证级别：`auto`（定向脱敏/向量/229-3/UI结构+typecheck+build门禁；全量 suite 留待远端/发版前）
- 自动化验证：
  - `tests/fix215a-ag-email-redaction.test.ts` :: `EMAIL-01 (215-A): AG funnels keep semver package coordinates readable; 229-1/U2 masks asset multipliers whole`
  - `tests/fix215a-ag-email-redaction.test.ts` :: `EMAIL-01 (215-A): AG runtime bridge caps stay 180/200 and keep trailing punctuation outside the masked span`
  - `tests/fix218a-ag-email-redaction.test.ts` :: `229-1 master sync: AG repo fixtures carry all 560 vectors (217-M/220-M/224-M/228-M/229-1 groups)`
  - `tests/fix218a-ag-email-redaction.test.ts` :: `220-M regressions under the 560-vector 229-1 master: AG every exit masks quoted-@, domain-literal, Chinese-glued suffix and .mov/clip@2x.mov whole`
  - `tests/fix224a-ag-free-text-callback.test.ts` :: `229-1/U3 free text via master whole-mask: short locals and sentence punctuation`
  - `tests/fix224a-ag-free-text-callback.test.ts` :: `229-1/U3 wiring: local EMAIL_IN_TEXT deleted and maskEmails delegates wholly to redactPrivateText default whole-mask (no callback)`
  - `tests/fix224a-ag-notification-email-mask.test.ts` :: `224-A/AG-01(1) AccountNotifier failure push: explicit detail whole-masks free text (229-1/U3) and the fallback detail masks the settled target; no account local part stays in clear`
  - `tests/notifications.test.ts` :: `v0.7.1: maskEmails masks every address in free text and leaves the rest alone`
  - `tests/error-log-funnel-wiring.test.ts` :: `AG-R1 wiring: the funnel redacts home paths and the bridge carries the same rule`
  - `tests/error-log.test.ts` :: `readErrorLogTail: long lines are capped`
  - `tests/path-redaction-vectors.test.ts` :: `229-1 AG 网络声明锚点：error-log display/log 按母版遮 IPv4 all、保留 127.0.0.1 与版本数，且不遮 IPv6/内网主机（本次未声明）`
  - `tests/home-redaction-ag-r1.test.ts` :: `AG-R1 漏斗：先脱敏后截断——主目录跨 200/300/400 字截断边界不泄漏用户名残片`
### REQ-28：派单 240-R84 独立审查阻断清零（4 必修 + 4 修复引入，先红后绿，不改共享母版）
- 状态：`active`
- 来源：用户 2026-12-24 转派 R84 独立改动审查（`artifacts/self-check-204/redesign-229/review-r84-diff.md`）；基线 `bb725bc`，版本保持 `0.8.3`。本轮不运行 `sync-gates --apply`、不提前同步模板已更新的母版、不改 `shared/private-text-redaction.ts`/向量夹具、不发版/不安装重载插件。
- 原始需求：一轮集中先红后绿修净 8 项阻断并补高区分度回归。**必修**：①降级窗口迟到重关闸后恢复核验必须等降级期间在飞回合自然结束才 reloadAgent（不得 cancel/close 加速）；②启动对账软切终止提交统一第三类持续重试，不得 30s 耗尽卡在 draining 并残留“正在重试”；③取消到达“第二类写在飞、随后失败”窗口不得丢失，须按取消路径收敛不得继续到 ready；④`maybeAutoRecover` 目标匹配与已排除但有有效 fallback 的启动恢复首个提交须第一类 3s 边界，持续坏盘不得占锁拖住 tick。**修复引入**：⑤生产清理闭包须调 `stateStore.dispose()`，StateStore.dispose 唤醒初始读取退避并清后台重读定时器；⑥`#reloadAndVerify` 进入 reloading 提交保留刚裁剪的归档/关闭会话结果，不得重新 reloadAgent 或写回 reloading；⑦退避中取消 `InterruptForDrain` 不得丢弃已 `cancelAgent` 的会话及 pendingResumes，开闸后能正确续跑一次；⑧`startupCredential` 只在入口提交成功后、onChanged/republish 之前更新，入口写失败重试时旧已提交 recovery 的白名单/守卫/账本不变。
- 验收场景与真实宿主契约：
  1. `server/state.ts`：`dispose()` 置位、清后台重读 timer、解除 recovery handler 并唤醒 `#sleepReadRetry`；读取回退后可取消睡眠立即返回，dispose 后 `#tryLoadVariant` 不再替换状态/规范化写盘；`index.server.ts` 清理闭包在 `engine.dispose()` 后调用 `stateStore.dispose()`。
  2. `server/transaction.ts`：`#degradedRecoveryTxId` 仅对 r2-4 迟到恢复路径生效，`maybeAutoRecover` 在 activeTurn/status running/bridge.busy 未清空时延后返回、不占锁不推进退避；`retryRecovery`/`skipUnverifiedRecovery`/`#commitRecoveryReloadEntry`/`#reloadAndVerify` 同路径等在飞自然空闲，不调用 cancelAgent/closeBridges/reloadAgent 加速。
  3. 启动对账软切走 `#abortSoftSwitch(..., "recovery")` → `#settleCanceled(kind:"recovery")`，250ms→5s 持续重试直到成功或 dispose；非 io 终局清提示并记脱敏错误；成功后 canceled、开闸、清“正在重试”。
  4. `#commit` 在 IO 失败后、退避登记前/唤醒后/预算耗尽前统一重评 `cancelApplicable()`；写入飞期间 cancelWaiting 的已接受取消在失败后立即转 `#commitCanceledAfterInterrupt`；InterruptForDrain 将已实际 cancelAgent 的 interruptedIds/originalNativeIds/pendingResumes 作为 carry 原子写入 canceled（confirmed=true，按 sentKeys/同 agent+turn 去重），job finally 触发续跑；已被取消中断且原账号正余额的 switch resume 在 canceled 同 tx 下允许按既有正额度/空闲校验恰好续跑一次。
  5. `maybeAutoRecover` 目标匹配/`retryRecovery` 目标匹配经 `#commitRecoveryReloadEntry` 先按 r2-4 等待、裁剪归档会话，再以第一类 3s 提交 reloading 并携带裁剪后的 ids/originalNativeIds/outcomes，target 信任随提交成功原子发布；`#reloadAndVerify` 复用预裁剪结果不二次采样。目标已排除且有效 fallback 时 `#escalateTargetFailureFromRecovery(...,"entry")` 首个 draining 提交为第一类，失败不抛入 `#handleJobFailure` 第三类长期占锁；无 fallback 保持原 recovery 详情/账本不变。
  6. `#commit/#commitOrThrow/#commitExisting/#settleSwitchSuccess` 支持提交成功选项 `trust`：仅 result.ok 时在清除提示与 onChanged→republish 之前调 onCredentialTrust；所有事务路径预置信任迁移为相应提交选项（startSwitch/retryRecovery/maybeAutoRecover/escalate/runSwitch handleTargetFailure/凭据恢复/skipUnverifiedRecovery），写失败期间继续用旧 startupCredential 投影旧已提交 recovery，闸门/守卫/白名单逐项不变。
  7. 回归诚实度：`fix229-ag-commit-retry` R2-2a/R2-3 的恒真断言替换为取消无中断/无续跑、最终只 reload 未 verified 的 s2 等真实断言；新阻断测试使用真实 StateStore+RuntimeBroker+GuardWriter+Publisher+Engine 与注入 rename ENOSPC，不触真实凭据。R84-FIX 红基线 `evidence/r84-fix/red-baseline-r84-blockers.log`（11 tests：2 pass【MUST2b dispose 特征与 MUST4b retryRecovery 既有入口】/9 fail，8 阻断全部红）→修复后全绿。
  8. 全量测试实时同步（公司-笔记本在基线 bb725bc 跑完整 `npm test` 暴露的两个清单外既有文件）：`tests/auto-continue.test.ts` setup 先断言 U3 `RuntimeBroker` 构造即 blocked，再显式 `setGate(false)` 模拟生产 publisher 加载账本后的开闸稳态；各闸门停靠/重开用例继续自行 setGate，15/15 绿。`tests/unhandled-rejection-wiring.test.ts` 旧 `.slice(0,300)` 源码正则更新为锁住 `sanitizeLogText(message, { maxLength: 300, truncationMarker: "" })` 并禁止脱敏后手工 slice，同时以同漏斗行为断言超长敏感输入结果 ≤300 且不残留邮箱/凭据，6/6 绿。红基线 `red-fullsuite-sync-two-files.log`（21 tests：6 pass / 15 fail）→ `green-fullsuite-sync-two-files.log` 21/21 绿。
  9. 取舍：R84 建议 2（首次新建/规范化回写失败的后台补偿写）与建议 3（第一类入口在任何提交前失败时更早清除旧 not-started 提示）本轮未改，保持低风险小范围；建议 1 的真空断言与关键行为覆盖缺口已随第 7 条与新增回归收口。全量 npm test/真实宿主重载与 E2E 不在本轮验证范围，留待发版前。
- 验证级别：`auto`
- 自动化验证：
  - `tests/fix240-r84-recovery-blockers.test.ts` :: `R84-必修-1 降级窗口在飞回合自然结束前 maybeAutoRecover 不得 reloadAgent；结束后才核验并开闸`
  - `tests/fix240-r84-recovery-blockers.test.ts` :: `R84-必修-2 启动软切 draining + 持续 ENOSPC 超过 30s 仍持续重试，磁盘恢复后自动 canceled 并开闸清提示`
  - `tests/fix240-r84-recovery-blockers.test.ts` :: `R84-必修-2b 启动软切持续坏盘时 dispose 唤醒等待、清除重试提示并停止任何后续提交/定时器`
  - `tests/fix240-r84-recovery-blockers.test.ts` :: `R84-必修-3 switching 提交在飞时接受取消，随后该次写 ENOSPC：放弃原请求并按取消路径落定 canceled，不得到 ready`
  - `tests/fix240-r84-recovery-blockers.test.ts` :: `R84-必修-4 maybeAutoRecover 目标已匹配分支：持续 ENOSPC 在约 3s 第一类边界返回、账本仍 recovery、释放锁并给终态提示`
  - `tests/fix240-r84-recovery-blockers.test.ts` :: `R84-必修-4b retryRecovery 目标已匹配分支：入口提交 ENOSPC 约 3s 明确报错、账本/闸门不变并释放锁`
  - `tests/fix240-r84-recovery-blockers.test.ts` :: `R84-必修-4c maybeAutoRecover 目标已排除但选出有效 fallback：启动恢复的首个 draining 提交同样受 3s 第一类边界约束，不拖入第三类长期占锁`
  - `tests/fix240-r84-lifecycle-blockers.test.ts` :: `R84-修复引入-1a 生产清理闭包同步调用 stateStore.dispose()，与 engine.dispose 一并停止旧代读者/定时器`
  - `tests/fix240-r84-lifecycle-blockers.test.ts` :: `R84-修复引入-1b StateStore.dispose 立即唤醒初始读取退避睡眠、清后台重读定时器且不再写盘`
  - `tests/fix240-r84-lifecycle-blockers.test.ts` :: `R84-修复引入-2 maybeAutoRecover 目标恢复先裁剪归档会话：s3 从未传入 reloadAgent 且不出现在任何 reloading 提交`
  - `tests/fix240-r84-lifecycle-blockers.test.ts` :: `R84-修复引入-3 interrupt 提交退避中取消：canceled 原子保留 interruptedIds/pendingResume，开闸后续跑恰好一次`
  - `tests/fix240-r84-lifecycle-blockers.test.ts` :: `R84-修复引入-4 旧已提交 recovery 目标信任白名单 [s1]：新 startSwitch 入口持续 ENOSPC 失败，账本/闸门/守卫/信任逐项不变`
### REQ-29：派单 240-R84 r2 归零复审唯一阻断闭环（InterruptForDrain carry 跨 canceled/progress 失败随 recovery 原子落账）
- 状态：`active`
- 来源：`artifacts/self-check-204/redesign-229/review-r84-diff-r2.md`（基线 `44d3b78`，必修=0、修复引入=1）；仅修净首轮 FI-3 未彻底闭环的 carry 生命周期，不发版/不动共享母版/向量/版本 `0.8.3`，不顺手改非阻断建议-1/2/3。
- 原始需求：`#interruptBusySessions` 已真实 `cancelAgent` 产生的 carry 此前只绑定于单次 canceled 提交成功；若 canceled 自身 ENOSPC 超 30s（或非 io 失败）转 `#handleJobFailure` 第三类 recovery，或 InterruptForDrain 的 progress 自身持续失败转第三类 recovery，recovery apply 未合并 carry，导致已中断会话 `ids/interruptedIds/originalNativeIds/pendingResumes` 丢失。
- 验收场景与真实宿主契约：
  1. `SwitchEngine` 实例保存 `#pendingInterruptCarry:{ txId, carry, confirmOnRecovery } | null`；`#startJob` 启动与 `finally` 收尾必须清空，绝不跨 job 残留。
  2. 提取纯内存确定性合并函数 `mergeInterruptCarryIntoDraft`：将 carry 的 `ids/interruptedIds/originalNativeIds` 原子并入最新当前事务，并把 `pendingResumes` 按 `sentKeys` 与同 `agentId+turnId` 去重后追加，`confirmed` 统一设为 `confirmOnRecovery`；重复 apply/重试不重复追加、不覆盖既有登记。
  3. `#interruptBusySessions` 完成真实 `cancelAgent`、构造 carry 后、调用 progress `#commitOrThrow` 前立即登记 `#pendingInterruptCarry`（初始 `confirmOnRecovery=false`）；progress 成功由 `#commitOrThrow` 成功边界立即清空。
  4. 进入 `#commitCanceledAfterInterrupt` 时将匹配 txId 的 `confirmOnRecovery=true`；canceled 提交调用同一合并函数且确认全部中断续跑登记；成功清空并触发续跑；若 canceled 持续 `/io` 耗尽或非 io 失败，不清空，由 `#handleJobFailure` 承接。
  5. `#handleJobFailure` 的第三类 recovery `apply` 中只要 `#pendingInterruptCarry.txId===current.id` 即原子合并 carry（`confirmed=confirmOnRecovery`）；recovery 提交成功后立即清空。恢复后自动恢复/再次取消链路按已提交账本处理这些登记：`confirmed=true` 路径完成切号后恰好续跑一次；`confirmed=false` 路径先经既有 `#confirmInterruptedResumes` 权威确认/移除，随后同样恰好续跑一次，不漏发、不重复。
  6. 覆盖 progress 失败与 canceled 失败两条同类路径；红基线 `evidence/r84-fix-r2/red-baseline.log`（lifecycle 7 tests：5 pass / 2 fail，A/B 均实际丢 carry）→修复后全绿。
- 验证级别：`auto`
- 自动化验证：
  - `tests/fix240-r84-lifecycle-blockers.test.ts` :: `R84-r2 修复引入-3A 退避中取消且 canceled 写持续 ENOSPC 超 30s：第三类 recovery 完整携带已中断会话与 confirmed 续跑登记，恢复后恰好续跑一次`
  - `tests/fix240-r84-lifecycle-blockers.test.ts` :: `R84-r2 修复引入-3B 无用户取消但 InterruptForDrain progress 写持续 ENOSPC 超 30s：第三类 recovery 完整落账 interruptedIds/originalNativeIds/pendingResumes 并可恢复续跑一次`
### REQ-30：派单 240-R84 r3 终审最后收口（ready 结案提交内原子权威确认/清理未确认 InterruptForDrain 续跑登记）
- 状态：`active`
- 来源：`artifacts/self-check-204/redesign-229/review-r84-diff-r3.md`（基线 `f272e40`，必修=0、修复引入=1）；只收口 progress 失败 recovery 的 `confirmed:false` 在目标邮箱已匹配自动恢复与手动 skip 结案 ready 路径漏确认导致永久漏发；不碰共享母版/向量/版本 `0.8.3`，不顺手改非阻断建议/可选。
- 原始需求：无用户取消的 InterruptForDrain progress 写持续 ENOSPC 转第三类 recovery 时，carry 的 `pendingResumes` 保持 `confirmed:false` 等待权威确认。若随后 `maybeAutoRecover` 走当前邮箱已匹配目标 → `#commitRecoveryReloadEntry` → `#recoverPostWriteReload` → `#reloadAndVerify` 直接 ready，或手动 `skipUnverifiedRecovery` 直接 ready，不得留下 ready + `confirmed:false` + `sent=[]` 的永久漏发。不得在 first-class 3s 入口 `#commitRecoveryReloadEntry` 前增加写盘/额外 `state.update`；必须把确认与 ready 落定做成同一原子提交。
- 验收场景与真实宿主契约：
  1. `#classifyUnconfirmedSwitchResumes(txId)` 为只读判定：筛选当前 `origin==="switch" && switchId===txId && !confirmed` 的行，复用权威 `fetchTailTimeline` 查询：若该 turnId 已见 `turn_completed` 归入 `dropKeys`（正常完成不得误重发）；否则（含 `fetchTailTimeline` 失败保守确认）归入 `confirmKeys`。不调用 `state.update`、不写盘、不改变第一类入口 3 秒预算。
  2. 提取纯草稿应用函数 `applyConfirmedSwitchResumes(draft, txId, classification)`：在事务 `apply` 中只处理仍 `!confirmed` 且匹配 txId 的 switch 行，把 `confirmKeys` 置 `confirmed:true`、精确删除 `dropKeys`；其它事务/其它 origin/已确认行不动。
  3. 所有从 `recovery`/`reloading`/`resuming` 结案到 ready 的出口统一由 `#settleSwitchSuccess`（唯一 ready 写入点，调用方含 `#reloadAndVerify settleSuccess`、手动 `skipUnverifiedRecovery`、`#handleIncompleteReload` 自动隔离及 `#runSwitch`）在进入 ready 提交前执行只读分类，并在该次 ready `#commit` 的同一 `apply` 中原子应用；提交成功走既有 onChanged 发布/开闸与 `#triggerResumes("all")`，已确认登记被 `processResumes` 恰好补发一次，已 `turn_completed` 的删除不重发。
  4. 用例 C：progress 持续 ENOSPC 超 30s → recovery（pending 为 `confirmed:false`）→ 当前邮箱已匹配目标 → `maybeAutoRecover` 目标匹配 reload/verify ready → ready 提交已确认并收口，显式再驱动 `processResumes` 后 `sent` 恰好 1 条且再次调用不重复。
  5. 用例 D：同 recovery 改走手动 `skipUnverifiedRecovery` 结案 ready → 原子确认并恰好续跑一次；另一子场景权威 tail 该 turnId 已 `turn_completed` → 同一 ready apply 精确删除 pending，`sent=[]` 不误重发。红基线 `evidence/r84-fix-r3/red-baseline.log`（lifecycle 9 tests：7 pass / 2 fail，C/D 均命中 ready 残留 unconfirmed pending）→修复后全绿。
- 验证级别：`auto`
- 自动化验证：
  - `tests/fix240-r84-lifecycle-blockers.test.ts` :: `R84-r3 修复引入-3C progress 失败 recovery 的 confirmed:false 经目标邮箱已匹配自动恢复：ready 提交原子确认 pending，开闸后续跑恰好一次`
  - `tests/fix240-r84-lifecycle-blockers.test.ts` :: `R84-r3 修复引入-3D progress 失败 recovery 经 skipUnverifiedRecovery 结案：ready 提交原子确认并续跑一次；turn_completed 回合准确删除不重发`
### REQ-31：派单 240-AA-fix / R114 终审 3 项缺陷根治（F1 状态账本容量预算与 spool 反压、F2 Windows 8.3 短路径安全核验、Z1 AccountProvider 部分启动回滚）
- 状态：`active`
- 来源：`artifacts/final-audit-240-f2/report-240-F2.md` §4.3（F1 必修、F2 必修、Z1 建议；基线 `origin/main == origin/dev == 2ab8645c2862fd946ab88efd3d7f71a9c3d80458` / v0.8.5）；独立工作目录 `artifacts/work-240-aa-r114/repo`，仅提交并推送 `origin/fix/r114-aa-audit`；不修改 `package.json`/`package-lock.json`/`paseo-plugin.json` 版本（保持 `0.8.5`）、不碰 `shared/private-text-redaction.ts` 与共享脱敏向量、不动 `dev`/`main`/tag/线上插件/凭据。
- 原始需求：状态账本写入与读取的容量边界必须自洽，切号闸门关闭期间被拒绝的 prompt/steer 即使多到超过账本容量也绝不丢失、重启后绝不误报 `corrupt-reset`，待补发消息按原顺序原样恰好一次补发；Windows 上合法 8.3 短路径别名（如标准 `TEMP=C:\Users\ADMINI~1\AppData\Local\Temp`）不得阻断 ManagedBackend 启动，同时 symlink/junction/reparse point、越界、硬链接与类型安全校验一个都不能削弱；`AccountProvider.start()` 部分启动失败必须回滚使有界自动重试能真正自愈。
- 验收场景与真实宿主契约：
  1. F1 写入守卫：`StateStore.update` 与 `commitTransaction` 在原子落盘前统一按 `Buffer.byteLength(JSON.stringify(validated), "utf8")` 校验总大小，硬上限 `MAX_BYTES = 8 * 1024 * 1024`；任何会越界的更新/事务抛出 `StateCapacityError`（`code="STATE_CAPACITY_EXCEEDED"`）或以 `{ok:false,reason:"capacity",error}` 明确失败，绝不替换内存状态、绝不写坏盘、不残留临时文件；所有写入均经同一 `#writeAtomic`，因此写入器允许落盘的每个合法账本重启 `#classifyLedger` 都按 `ok` 读取，绝不误报损坏。
  2. F1 spool 反压：`ingestBlockedPrompts` 入账使用 `PENDING_LEDGER_BUDGET_BYTES = MAX_BYTES - 256 KiB` 字节软预算与 `PENDING_LEDGER_BUDGET_ENTRIES = 2048` 条计数软预算（`StateStore.update` 可选 `maxBytes`/`maxPendingResumes` 仅在串行区下调单次入账上限，计数超限抛同类 `StateCapacityError`）为派发/结算等关键小更新预留余量并防止海量极小消息饿死关键更新；某条 `gate-blocked` 合入会超限时在该条停止并保留该条与全部后续 spool 原始文件（不 ack、不截断、不改写源文件），仅对已持久登记或已去重的前缀 ack；前面消息补发结算腾出空间后的后续 tick/恢复轮再按拒绝顺序分批入账并原样补发，恰好一次。
  3. F1 重启/旧账本恢复：11 条各 262,144 UTF-16 单元的中文 `gate-blocked` 消息（旧写入器会落出 8,653,490 字节 >8 MiB）在现代码下首批入账不超过预算、其余完整留在 spool；新 `StateStore` 重开同一目录 `loadNotice===null`、无 `.corrupt-*` 备份、`autoSwitchEnabled:true` 与已入账待补发原文全部保留；`SwitchEngine` 后续轮次按原顺序补发全部 11 条、`sentKeys` 恰好 11、再次驱动不重复；旧 v0.8.5 已写出的 >8 MiB 但 schema 合法账本（≤64 MiB 恢复读上限）不再 `corrupt-reset`，先把最新的可投递 gate-blocked 尾部幂等写回同一受控 `blocked-prompts` spool 再原子重写 ≤ 预算账本，迁出前后负载/顺序零丢失（crash 于两步之间可幂等重放）。
  4. F2 合法 8.3 放行：Windows 上 `requireSafePath` 对 `resolve(path)` 从卷根/UNC 根逐段 `lstat` 确认无 symlink/junction/reparse point 后，仍调用 `realpath` 并以 `isCanonicalWin32Spelling` 校验规范长路径与目标等价：大小写不敏感、剥离 `\\?\` / `\\.\` 命名空间、卷/UNC 段逐段对应，仅当目标段是合法 DOS 8.3 短别名（`ADMINI~1`/`PROGRA~1.EXE` 形如 `prefix~digits[.ext]` 且 8.3 长度合法）时接受其单段长名展开；POSIX 保持逐字节相等。默认 Windows `TEMP/TMP` 不修改时真实 `ManagedBackend.listAccounts()` 用部署夹具正常启动并读到账号。
  5. F2 安全不回退：路径任一段为真实 symlink/junction（含指向合法部署的 junction 祖先、plugin 下 `managed-tools` 本身为 junction）以及文件硬链接（`nlink !== 1`）仍一律 `BackendError("CONFIGURATION") detail="unsafe managed-tools path"`，在 spawn 之前拒绝；最终 `isDirectory`/`isFile`/`nlink` 校验保留。
  6. Z1 部分启动回滚：`AccountProvider.start()` 在 `listen` 后的 `chmod`/`#writeEndpoint()` 任一失败时，`#rollbackFailedStart` 先复位 `#server=null`、destroy 已接入 socket、等待 `server.close()`、Unix 清理本实例 socket、按本实例 token 仅清理本实例发现文件，再重抛原始错误；`account-provider.json` 预建为目录致首次失败后删除目录，同一实例第二次 `start()` 成功写入含相同 token/address/pid 的发现文件并在原地址正常 `hello`，`dispose()` 删除发现文件；不得出现 `account provider already started`。
  7. 先红后绿与默认环境：红基线在 `2ab8645` 上新增测试并运行：F1 `4 tests: 0 pass / 4 fail`（写入 11 条被接受、commit 超限 accepted、11/11 入账且 spool 清空、旧账本重开 `corrupt-reset`）；F2 `3 tests: 2 pass / 1 fail`（8.3 短路径在 `server/managed-backend.ts:373` 抛 `CONFIGURATION: unsafe managed-tools path`，symlink/junction 与硬链接两例通过）；Z1 `1 test: 0 pass / 1 fail`（重试抛 `account provider already started`）。修复后默认未改 `TEMP/TMP` 的定向回归 F1 `4/4`、F2 `3/3`、Z1 `1/1` 全绿；全量 `npm test`（单元、前端结构、真实浏览器）与 `typecheck`、`build:check`、`embed-runtime --check`、`check-docs`、`check-requirements`、`check-log-sanitize` 全部门禁 PASS：默认未改 `TEMP/TMP=C:\Users\ADMINI~1\AppData\Local\Temp` 下 `npm test` exit 0（终跑 65s），单元 `tests 3548 / pass 3546 / fail 0 / cancelled 0 / skipped 2 / todo 0`，前端结构 `18/18 PASS`、真实浏览器端到端 `7/7 PASS`，`check-requirements` 为 `active=31 retired=0 bindings=273 hybrid=0 manual=0 uiReal=2`；完整实测见 `CHANGELOG.md` 顶部 `### Unreleased` 与交付回报。
- 验证级别：`auto`
- 自动化验证：
  - `tests/fix240-r114-f1-ledger-capacity.test.ts` :: `R114 F1 writer guard: oversized StateStore.update rejects with STATE_CAPACITY_EXCEEDED and keeps memory, disk and tmp clean`
  - `tests/fix240-r114-f1-ledger-capacity.test.ts` :: `R114 F1 writer guard: commitTransaction reports capacity without writing an oversized ledger or replacing memory`
  - `tests/fix240-r114-f1-ledger-capacity.test.ts` :: `R114 F1 e2e: 11 max-sized gate-blocked messages backpressure the spool, survive restart without corrupt-reset, and redeliver exactly once in order`
  - `tests/fix240-r114-f1-ledger-capacity.test.ts` :: `R114 F1 legacy migration: an already-oversized but schema-valid v0.8.5 ledger is recovered without corrupt-reset and every queued payload stays ordered`
  - `tests/managed-backend.test.ts` :: `R114 F2: deployed data dir passes safe path validation and ManagedBackend starts (real 8.3 alias when the volume provides one, otherwise normal long path)`
  - `tests/managed-backend.test.ts` :: `R114 F2 security: symlinked/junction ancestors and reparse managed-tools dirs are still rejected`
  - `tests/managed-backend.test.ts` :: `R114 F2 security: hard-linked deployment files remain rejected (nlink stays exactly 1)`
  - `tests/account-provider.test.ts` :: `R114 Z1: a failed post-listen start rolls back its listener and the same provider starts again once the obstacle is removed`

### REQ-32：派单 240-F2 r2 R114 独立复审清零（F1-r2-A 历史超限全量无损外置/非破坏容量隔离、Z1-r2 start/dispose 生命周期代际、W1 测试可移植性）
- 状态：`active`
- 来源：`artifacts/final-audit-240-f2/report-240-F2-r2.md`（对 `13fe7ab3f34bdd5d5298d0dc7686afe749a8c976` 的独立复审：必修 F1-r2-A/B、建议 Z1-r2、可选 W1；F2 与 Z1 顺序失败回滚已通过）；在 `fix/r114-aa-audit` 基于 `13fe7ab3` 追加新提交（不 amend），版本保持 `0.8.5`，受保护版本/共享脱敏文件零改动。
- 原始需求：旧 v0.8.5 写入器自然产生的合法超限账本，其不可自动投递的大条目（`gateUndeliverable:true`、`dispatchState:"needs-user-check"`、`prepared`/`dispatched` 等）也必须无损恢复，规范化后账本严格回到 8 MiB 内且后续普通状态写入/事务提交 100% 恢复；若穷尽外置仍 >8 MiB 或磁盘文件 >64 MiB 超过安全解析预算，严禁假健康 `available=true,notice=null` 死锁、严禁静默 `corrupt-reset` 覆写，必须进入明确可见非破坏容量隔离态并保留原文件。`AccountProvider.start()` 与同步 `dispose()` 并发必须零监听/零发现文件残留且实例可重启；F2 测试不得依赖某台机器默认 TEMP 必生成 8.3 短名。
- 验收场景与真实宿主契约：
  1. F1-r2 全量外置：`#recoverOversizedLedger` 在内存中先迁出可自动投递 `pending gate-blocked` 尾部到原始 `blocked-prompts` spool；仍 >`PENDING_LEDGER_BUDGET_BYTES` 时按正文 UTF-8 字节降序把剩余所有 `pendingResumes` 的 `text`（不区分 `origin`、`dispatchState`、`gateUndeliverable`）外置到受控 `ledger-payloads/<sha256>.json`（`version:1, kind:"pending-resume-text", sha256, text`，内容寻址、tmp+原子 rename、文件 0600/目录 0700、重试幂等），条目替换为有界 `textRef`，`origin/agentId/turnId/nativeIds/gateUndeliverable/dispatchState/lastError/confirmed/createdAt/gateSeq/originalMessageId/messageId/timelineSeqEnd` 等全部留在账本；只有候选 ≤8 MiB 才写 spool/外置正文并原子重写，规范化后严格 ≤8 MiB。
  2. F1-r2 回归与人工语义：11 条最大中文 `gateUndeliverable:true,needs-user-check` 旧账本（基线原始 >8.65 MiB）装载后 `available=true,notice=null`、无 `.corrupt-*`、磁盘 ≤8 MiB，11 条语义字段逐一原样，正文逐条可经内联或 `textRef` 内容寻址载荷逐字还原（SHA-256 匹配）；随后普通 `update`（改 `autoSwitchEnabled`/追加 `sentKeys`/`lastUsedAt`）与 `commitTransaction` 均成功落盘，重启后修改与 11 条人工条目语义保持。外置的 `needs-user-check` 可重试条目在 `retryNeedsUserCheck` 时经 `readLedgerTextPayload` 校验哈希后原样水合发送恰好一次，绝不发空正文；载荷缺失/损坏 fail-closed 转 `needs-user-check`。
  3. F1-r2 不可缩减隔离：含可外置大正文但外置穷尽后仍因非正文体量 >8 MiB 的 schema 合法账本，`load()` 后 `isAvailable===false`、`loadNotice.kind==="capacity-quarantine"`、无 `backupPath`、原 `state.json` 逐字节不变、不产生 `.corrupt-*`/`ledger-payloads` 半迁移副作用、日志仅脱敏容量诊断；`update` 抛 `StateLedgerQuarantinedError(code="STATE_LEDGER_QUARANTINED")`，`commitTransaction` 返回 `{ok:false,reason:"quarantined",error}`，重启仍隔离不自动重置。
  4. F1-r2 超解析上限隔离：磁盘普通文件 >64 MiB（旧写入器可产生的 86 条最大中文约 64.52 MiB 合法账本）不进入 `readFile/JSON.parse`，`load()` 直接 `capacity-quarantine`：`isAvailable=false`、`loadNotice.originalBytes` 为真实 stat 体积、原文件 SHA-256 前后一致、无 rename/reset/空账本；显式 `retryLoadNow` 仍隔离且原文件不变。
  5. Z1-r2 生命周期：`AccountProvider` 新增 `#generation`，`dispose()` 递增代际并置 `#disposed=true`；`start()` 捕获代际后在 `mkdir`、`#clearStaleEndpoint`、`#cleanupStaleSockets`、`listen` 完成、Unix `chmod`、`#writeEndpoint()` 每个跨 await 点复查 `ownsStart()`，失效立即经 `#rollbackFailedStart` 关闭 server、销毁 socket、清 Unix socket 与仅属本实例的发现文件（含 partial 普通文件）后返回；`const sp=start(); const dp=dispose();` 两者落定并等待 120ms 后拨号不连通、`account-provider.json` 不存在，同一实例随后 `start()` 成功发布正确 token/address 并正常 `hello`，再次 `dispose()` 清理干净且日志不含 token。
  6. W1 可移植性：`tests/managed-backend.test.ts` 不再在 Windows 无条件断言默认 `TEMP` 与 `realpath` 不同；检测到真实 8.3 短名时该端到端用例照常覆盖别名启动，未生成短名的 Windows 卷上作为合法普通长路径启动通过；另以纯导出谓词 `isCanonicalWin32Spelling` 确定性覆盖 `ADMINI~1→Administrator`、`PROGRA~1` 文件、大小写、`\\?\`/`\\.\`/UNC 命名空间、错长名/错盘符/POSIX 大小写拒绝，不依赖宿主 TEMP。
  7. r2 先红后绿（旧 `13fe7ab3`，默认 Windows `TEMP/TMP` 未改）：F1-r2 新增回归红基线 `3 tests / 0 pass / 3 fail`（`gateUndeliverable` 账本 8,655,313 B 超限拒绝普通更新；不可缩减超限误报 `available=true`；>64 MiB 被 `corrupt-reset` 自动清空）→修复后最终 F1-r2 `4 tests / 4 pass / 0 fail`；Z1-r2 红基线 `1 test / 0 pass / 1 fail`（同步 `start();dispose()` 后发现文件仍存在）→修复后含原 Z1 共 `2 pass / 0 fail`；W1 为可移植性测试调整，纯谓词与真实短 TEMP 端到端均绿。最终默认 `TEMP/TMP=C:\Users\ADMINI~1\AppData\Local\Temp` 原样 `npm test` exit 0（71s）：单元 `tests 3554 / pass 3552 / fail 0 / cancelled 0 / skipped 2 / todo 0`，前端结构 `18/18 PASS`，真实浏览器端到端 `7/7 PASS`；`typecheck`、`build:check`（host/installedSdk `0.22.4`、serverBytes `5744636`）、`embed-runtime --check`、`check-docs`（version `0.8.5`）、`check-requirements`（`active=32 bindings=279 uiReal=2`）、`check-log-sanitize`（`files=45 sanitizers=6`）全部 exit 0；详见 `CHANGELOG.md` 顶部 `### Unreleased` 与交付回报。
- 验证级别：`auto`
- 自动化验证：
  - `tests/fix240-r114-r2-ledger.test.ts` :: `R114-r2 F1: legacy 11 max-sized gateUndeliverable needs-user-check entries are externalized losslessly and ordinary ledger writes recover`
  - `tests/fix240-r114-r2-ledger.test.ts` :: `R114-r2 F1: irreducible oversized legacy ledger enters explicit non-destructive capacity quarantine, never healthy or corrupt-reset`
  - `tests/fix240-r114-r2-ledger.test.ts` :: `R114-r2 F1: disk ledger above the 64 MiB safe-parse limit is quarantined without reading, overwriting or corrupt-reset`
  - `tests/fix240-r114-r2-ledger.test.ts` :: `R114-r2 F1: an externalized needs-user-check deliverable entry hydrates its verbatim text on manual retry and redelivers exactly once`
  - `tests/account-provider.test.ts` :: `R114-r2 Z1: synchronous dispose immediately after start leaves zero live listener or discovery file and the same instance can restart`
  - `tests/managed-backend.test.ts` :: `R114-r2 F2 W1: canonical spelling predicate covers DOS 8.3 aliases deterministically without relying on host TEMP`

## 非目标与显式取舍

- 仅支持 Windows 与 Ubuntu Linux（x64/arm64）主机；其他平台为永久 hostProblem，插件加载但停止 tick 空转（用户已接受的平台边界）。
- 自动续跑是对闭源 agy 生成重试耗尽缺陷的受控缓解而非根治（每回合上限/熔断/额度优先/可中断），非 agy 缺陷本身修复。
- 插件不读取任何推送 token；通知经 Paseo 官方通知服务。**229-1/U3 起**：结构化账号字段（priorEmail/targetEmail/quota.email）继续经独立 `maskEmail` 可辨认部分打码（本地部 ≤5 首字符+`***`、更长首 3+`***`+尾 2、普通域名保留、IPv4/IPv6 域字面量整体 `[域名已隐藏]`）；自由文本详情（失败 detail 等）改由共享母版默认 `[邮箱已隐藏]` 整段遮蔽，不保留本地部或域名，不再保留本地邮箱正则/回调/后处理。
- 切号失败绝不回滚切回原账号（前向-only），非新账号问题自动重走切号流程。

## 需求变更记录

- `2026-12-25`（派单 240-F2 r2，独立分支 `fix/r114-aa-audit` 在 `13fe7ab3f34bdd5d5298d0dc7686afe749a8c976` 上追加新提交不 amend，版本保持 `0.8.5`，不改 `package.json`/`package-lock.json`/`paseo-plugin.json`/`shared/private-text-redaction.ts`/共享向量）：新增 REQ-32，清零复审必修 F1-r2-A/B、建议 Z1-r2、可选 W1。**F1-r2**：新增 `server/ledger-payloads.ts`（`LEDGER_PAYLOAD_DIR="ledger-payloads"`、`ledgerTextRef`、`writeLedgerTextPayload`、`readLedgerTextPayload` 校验版本/kind/文件名/SHA-256）；`server/state.ts` `pendingResumeSchema` 增可选 `textRef`，新增 `StateLedgerQuarantinedError`/`isStateLedgerQuarantinedError`、`StateLoadNotice.kind` 增 `"capacity-quarantine"` 及 `originalBytes/limitBytes/remainingBytes`、`StateStore.isQuarantined`；`#recoverOversizedLedger` 两阶段（spool 可投递尾部 + 所有剩余大 `text` 外置 `textRef`）纯内存规划且仅在候选 ≤8 MiB 后落副作用，穷尽后仍 >8 MiB 返回不可缩减；`#classifyLedger` 对普通文件 >64 MiB 直接 quarantine 不读取不重置；`update`/`commitTransaction` 在隔离态分别抛 `STATE_LEDGER_QUARANTINED`/返回 `reason:"quarantined"`；`server/transaction.ts` 新增 `#hydrateResumeText`/`#markResumeTextUnavailable`，`#processOneResume` 与 `pruneStaleResumes` 对 `textRef` 惰性水合且 fail-closed。**Z1-r2**：`server/account-provider.ts` 新增 `#generation`，`dispose()` 递增，`start()` 逐 await 与 listen 后复查 `ownsStart()`，失效经 `#rollbackFailedStart` 回收监听/socket/本实例发现文件。**W1**：`tests/managed-backend.test.ts` 修改 R114 F2 标题与断言为条件真实短名/普通长路径，新增 `isCanonicalWin32Spelling` 合成向量用例。新增回归 6 条绑定 REQ-32（F1-r2 4/Z1-r2 1/W1 1），先红后绿定向数字 F1-r2 `0/3→4/4`、Z1-r2 `0/1→1/1`（含原 Z1 2/2）。
- `2026-12-25`（派单 240-AA-fix / R114，独立分支 `fix/r114-aa-audit`，基线 `2ab8645c2862fd946ab88efd3d7f71a9c3d80458` / v0.8.5，仅提交并推送 `origin/fix/r114-aa-audit`，不改版本号/共享母版/共享向量/线上插件/凭据）：新增 REQ-31，根治终审 F1/F2/Z1。**F1**：`server/state.ts` 新增 `MAX_BYTES`/`LEDGER_HEADROOM_BYTES`/`PENDING_LEDGER_BUDGET_BYTES`/`StateCapacityError`/`isStateCapacityError`，`#writeAtomic` 落盘前按真实 UTF-8 字节数守卫（`update` 可传更低 `maxBytes`），`commitTransaction` 区分 `reason:"capacity"`；`#classifyLedger` 对 ≤64 MiB 且 schema 合法的历史超限账本可读，`#recoverOversizedLedger` 经 `server/blocked-prompts.ts` 新增 `writeBlockedPromptSpoolRecord` 幂等迁出尾部到原始 spool 后规范化重写；`server/transaction.ts` `ingestBlockedPrompts` 对容量错误在该条 `break` 保留该条及之后 spool，`#recordBlockedPrompt` 入账传 `PENDING_LEDGER_BUDGET_BYTES` 软预算，`#commit` 对 `capacity` 记脱敏日志且不进入 IO 重试。**F2**：`server/managed-backend.ts` `requireSafePath` 在 Windows 逐段 `lstat` 拒 reparse 后仍以 `realpath` + `isCanonicalWin32Spelling` 校验大小写/命名空间/卷段/合法 DOS 8.3 短别名等价，POSIX 严格相等，类型与 `nlink===1` 保留。**Z1**：`server/account-provider.ts` `start()` 对 bind 后失败调用 `#rollbackFailedStart` 关闭 server、销毁 socket、清理本实例 socket/发现文件并复位 `#server=null` 再重抛。新增回归 8 条绑定 REQ-31（F1 4/F2 3/Z1 1），先红后绿定向数字 F1 `0/4→4/4`、F2 `2/3→3/3`、Z1 `0/1→1/1`；详细全量实测见 `CHANGELOG.md` 顶部 `### Unreleased` 与交付回报。
- `2026-12-24`（派单 228-A 阶段二，基线 dev `709f0c1` / v0.8.3，两仓普通提交并推送 `origin dev`，不改版本号/不发版/不安装重载插件/不改顶层 `scripts/` 或其他 8 仓）：新增 REQ-25。仅按 `--repos agent-evolver,antigravity-accounts` 同步 228-M：`shared/private-text-redaction.ts` `13a1fb26…`、487 向量 `a494b1f3…`、`server/local-daemon-connection.ts` `c779a7e2…`；`npm run generate:runtime` 重建 runtime 与 `runtime-assets.generated.ts` 且 `embed-runtime --check` exit 0。新增 `tests/fix228a-ag-sdk-logger-228m.test.ts` 3 条：真实 `createSanitizedSdkLogger` 默认 `pathMode:"all"` 隐藏 `/etc`、`C:\ProgramData`、`D:\...`、`\\fileserver\...` 与顶层 msg `/opt`，主目录为 `~`；显式 `pathMode:"home"` 与 `redactAndCapLog` 旧默认保持；闭合（12 字 `<32` 末行）/未闭合截断合成 PEM 整块单个 `<REDACTED>`、零片段泄漏。首跑 1 条因路径后英文尾词保留范围预期过宽红，按母版真实“路径段连同尾部英文词一并遮蔽”的精确占位收紧期望后 3/3 绿（未改产品代码/未放宽隐私断言）。`tests/fix218a-ag-email-redaction.test.ts` 注释/标题/长度与唯一 id 断言由 475 224-M 更新为 487 228-M，active 绑定同步；历史 REQ-23 的 475 记录保留历史。首轮 AG 全量 3 条 bridge 多行向量失败后修正 `tests/path-redaction-vectors.test.ts` 的折叠/180·200 字截断 oracle（不改生产契约/向量/禁用词/幂等断言），定向 1948/1948 绿；随后主控调整节奏，撤销排队的最终 AG 全量（只结束本单自建进程树），故最终内容未跑完 AG 全量，留待 229 重写/发版前必跑。最终定向门禁与受影响测试全部 0 失败，证据见 `artifacts/self-check-204/fix-228a/report-228a-stage2.md`。

- `2026-12-24`（派单 228-A 阶段一，基线 dev `709f0c1` / v0.8.3，阶段一当时仅改工作树；已随阶段二合并普通提交并推送 `origin dev`，仍不改版本号/不安装重载插件/阶段一未改共享母版与 runtime 生成件）：新增 REQ-24。根因 `server/switch-guard.ts` `SwitchGuardWriter` 仅以一个内容字符串 `#queuedContent` 代表在途/排队，首写 A1 失败时 `finally` 误清了后来入队的同内容 A2 的占位，回退到上一已写态 P 的 `update(P)` 因 `#queuedContent===null` 被空闲节流吞掉，最终磁盘残留过期 active draining。修复：新增 `#latestTicket`，每次真正入队分配单调 ticket，`finally` 仅当 `ticket === #latestTicket` 才清 `#queuedContent`，使仍有最新在途/排队写入时绝不吞回退 P。新增真实 `SwitchGuardWriter` + 注入 `renameFn` 回归 `tests/fix228a-ag-switch-guard-ticket.test.ts`：旧代码尝试序列缺 rollback 且最终磁盘为过期 active（红）→修复后尝试序列含最后一次 idle 且与初始 P 基线逐字节一致（绿）；相关 r37/224a/audit-145/active-poll-guard 共 36/36 绿。同步 `OVERVIEW.md` 与 `CHANGELOG.md` Unreleased；证据 `artifacts/self-check-204/fix-228a/`（不入 Git）。

- `2026-12-24`（派单 224-A 阶段二，基线 dev `5eaac9c` / v0.8.3，仅提交并推 `origin dev`、不发版、不改版本号）：新增 REQ-23。执行 `node scripts/sync-gates.mjs --apply --repos agent-evolver,antigravity-accounts` 同步 224-M 母版与 475 条向量，`npm run generate:runtime` 重建 `runtime/private-text-redaction.mjs` 与 `server/runtime-assets.generated.ts` 且 `embed-runtime --check` PASS。**AG-01 阶段二**：删除 `server/notifications.ts` 本地 `EMAIL_IN_TEXT` 与后处理，`maskEmails` 改调 `redactPrivateText(text,{mode:"all",redactEmails:true,emailPlaceholder:(address)=>maskEmail(address)})`；结构化账号字段仍只走 `maskEmail` 一次。新增 `tests/fix224a-ag-free-text-callback.test.ts` 8 条（旧代码 7 红 → 新 24/24 绿），覆盖短/长本地部、引号内部 `@`/空格/转义、atext、EAI/混写 IDN、版本前缀域名、IPv4/IPv6 零 IP；按主控裁定记录母版安全契约：超长本地部 `aaa***aa@…` 与多标签总长 ≥32 且每标签 <32 域名保留，单标签连续 ≥32 字符经后续长密钥规则输出 `a***@[REDACTED].example.com`，母版未改。**AG-02 收口**：`#settleCanceled` 统一 `#abortByUserCancel`/`#abortSoftSwitch` 先 `#saveTxIfCurrent` 落盘 canceled 再复核未销毁/当前同 id/phase/completedAt 才 `#setGate(false)` + `triggerResumes("all")`；新增用户取消与软切放弃 ENOSPC 两条回归，旧代码两条红（broker 被提前打开）→新绿，与既有落定/守卫/transaction 测试 90/90 绿。同步更新 `tests/fix218a-ag-email-redaction.test.ts`（475 向量计数与标题）与 `tests/error-log-funnel-wiring.test.ts`（回调接线断言）及 REQ-19/21 绑定标题；证据 `artifacts/self-check-204/fix-224a/stage2/`。

- `2026-12-24`（派单 224-A 阶段一，基线 dev `5eaac9c` / v0.8.3，仅改工作树不提交/不推送、不发版、不改版本号）：新增 REQ-22，修订 REQ-10 的落定顺序与非目标通知口径。**AG-02**：`#settleSwitchSuccess` 改为先持久化 ready、成功后再次确认账本仍是该 ready 事务才直接 `setGate(false)` 并写成功事实/续跑，失败或返回 false 保持闭闸及白名单；新增真实 broker/state/writer 的手动跳过与自动恢复 ENOSPC 两条回归，更新 READY-1 与 FAIL-1/STALE-1。**AG-01 阶段一第 1 点**：`maskEmail` 任意长度本地部打码（≤5 首字符+`***`，>5 首3+`***`+尾2），引号/转义/atext/EAI 不再原样，普通域名保留、域字面量 `[域名已隐藏]` 零 IP；修复失败回退模板二次打码；新增通知部分打码 7 条回归并按契约更新 `tests/notifications.test.ts` 短本地部期望。自由文本改用共享母版唯一扫描器回调及删除本地 `EMAIL_IN_TEXT` 留待母版定稿后的阶段二。证据 `artifacts/self-check-204/fix-224a/antigravity-accounts/`。

- `2026-12-24`（派单 220-A 阶段二，基线 dev `c532134` / v0.8.3，仅推 `origin dev`、不发版、不改版本号）：经 `sync-gates --apply --repos antigravity-accounts` 同步 220-M 共享母版 `shared/private-text-redaction.ts`（SHA-256 `f165b1e5…`）与 `tests/fixtures/path-redaction-vectors.json`（SHA-256 `a711ddcb…`，444 条）；`node scripts/embed-runtime.mjs` 重建 `runtime/private-text-redaction.mjs` 与 `server/runtime-assets.generated.ts`，`embed-runtime --check` PASS。`tests/fix218a-ag-email-redaction.test.ts` 补 220-M 组覆盖服务器 `maskEmails`/`sanitizeLogText`/`sanitizeDisplayText`、生成 runtime 与 bridge `redactDiagnostic`/`sanitizeLogText` 对五类输入精确输出与幂等；旧 217-M 三文件副本上 220-M 用例红（引号本地部只遮内层），恢复 220-M 后绿（含更新 444 计数标题共 4/4）；历史 218-A 的 353 记录保留。新增 REQ-21 与绑定、`CHANGELOG.md` Unreleased 同步；同步更新 `tests/path-redaction-vectors.test.ts`：AG 既有公网 IPv4 打码对 6 条畸形/未闭合域字面量向量更严输出 `[ip-redacted]`，以生产同式显式映射期望后 444 向量 1776/1776 绿（首轮 npm test 此处 18 红已修，不删减/不放宽断言）。证据 `artifacts/self-check-204/fix-220a/stage2/`（不入 Git）。


- `2026-12-24`（派单 220-A 阶段一，基线 dev `c532134` / v0.8.3，仅改工作树不提交/不推送、不发版、不改版本号）：**AG-Z2-01-R1** `server/transaction.ts` `#releaseReservation(token)` 在 token 匹配清空 reservation 后调用 `this.#deps.onChanged?.()`，生产 `onChanged -> refreshSwitchGuard` 于 `inFlight=false` 后重新派生并写入 switch guard；`startSwitch` 保持先 `#restoreGate(priorGate)` 恢复真实 broker、再于 finally 释放 reservation、释放后刷新 guard 的顺序，`#startJob` 原子交接单飞不变量不变；`retryRecovery`/`skipUnverifiedRecovery`/`maybeAutoRecover`/`markSessionReloaded` 等仅释放 reservation 的出口统一经此刷新。`server/switch-guard.ts` `SwitchGuardWriter.update` 仅在 `#queuedContent === null` 时按上次已写内容节流，防止 rollback -> idle 回退快照被丢弃而让在途 active 快照成为最终盘面。`tests/fix218a-ag-z2-01-gate-rollback.test.ts` 改用真实 `RuntimeBroker` + 真实 `deriveSwitchGuardState` + 真实 `SwitchGuardWriter` 落盘内容断言 3 条：旧代码 2 红（最终盘 active:true/phase switching、markSessionReloaded 后 active:true）→修后 3/3 绿；相关 `tests/transaction.test.ts`、`tests/r37-switch-guard.test.ts` 93/93 绿。REQ-20 与绑定、`CHANGELOG.md` Unreleased 同步；证据 `artifacts/self-check-204/fix-220a/antigravity-accounts/`（不入 Git）。


- `2026-12-24`（派单 218-A / 阶段二终轮收敛根治，基线 dev `f2f9135` / v0.8.3，只推 dev、不发版、不改版本号、不打 tag、不安装/重载线上插件）：经 `sync-gates --apply --repos antigravity-accounts` 同步 217-M 共享母版 `shared/private-text-redaction.ts` 与 353 条向量；`node scripts/embed-runtime.mjs` 重建 `runtime/private-text-redaction.mjs` 与 `server/runtime-assets.generated.ts`，`embed-runtime --check` PASS。新增 `tests/fix218a-ag-email-redaction.test.ts` 覆盖连字符后缀（`alice@example.com-please`/`-oncall`/`-2fa`/`--retry`）、ASCII 二级域+IDN TLD（`alice@example.中国`、`alice@sub.例子.公司`）、CJK 紧邻、atext 标点（`alice&bob@example.com` 等）与引号本地部（`"alice ops"@example.com`）经服务器各出口、生成 runtime 与 bridge 整封遮蔽且保留外部标点/词缀、幂等、零残片；`icon@2x.webp`/`left-pad@1.3.0-rc` 不误伤。旧生成 runtime 基线该文件红（`fix-218a/red-218a-ag-redaction-and-gate.log`），重建后绿。**AG-Z2-01**：`server/transaction.ts` 新增 `getGate?` 依赖、`#setGate/#snapshotGate/#restoreGate` 与 `#gateState` 镜像；`startSwitch` 在 `setGate(true)` 前记录原 blocked/allowed，`#saveTx` 抛错且未交接 job 时立即回滚 gate 并刷新 switch guard；`index.server.ts` 注入 `getGate: () => ({ blocked: broker.isBlocked(), allowAgentIds: broker.allowedAgentIds() })`。唯一落定函数保留 154-C/READY-1 源码约束的直接 `this.#deps.setGate(false)` 并同步镜像。新增 `tests/fix218a-ag-z2-01-gate-rollback.test.ts` 2 条真实 `RuntimeBroker` 对抗回归：旧代码红（写盘拒绝后 `broker.isBlocked()` 实为 true、allowed 清空），修复后绿且重试可正常切号；REQ-19 与绑定入档，`CHANGELOG.md`/`OVERVIEW.md` Unreleased 同步。

- `2026-12-24`（派单 215-A / 阶段二收敛根治，基线 dev `be8bc0e` / v0.8.3，只推 dev、不发版、不改版本号、不打 tag、不安装/重载线上插件）：**EMAIL-01** 经 `sync-gates --apply --repos antigravity-accounts` 同步 213-M 共享母版 `shared/private-text-redaction.ts` 与 292 条向量；`runtime/agy-bridge.mjs` 保持唯一委托生成的共享模块（无本地邮箱补偿正则），补充 213-M 规则注释（尾随 `.`/`-` 先裁后校验、整封邮箱先于长秘密串、资产/版本号不误伤，先完整脱敏后 180/200 截断）；运行 `node scripts/embed-runtime.mjs` 重新生成 `runtime/private-text-redaction.mjs`（stripTypeScriptTypes 纯 JS）与 `server/runtime-assets.generated.ts`（嵌入最新 bridge 与生成模块），`embed-runtime --check` exit 0。新增 `tests/fix215a-ag-email-redaction.test.ts` 4 条：`maskEmails`/`sanitizeLogText`/`sanitizeDisplayText`/bridge `redactDiagnostic`/`sanitizeLogText` 对句末 `.`/`-`/省略点/Markdown/反引号/中文紧邻/弯引号/`o'brien@`/`alice!@`/36 与 64 字本地部/40 字域名标签/数字域邮箱整封遮蔽（`[email-redacted]` 或 `<email>`）并保留标点、幂等、零残片、无 `[redacted]@` 半遮；资产倍率与 semver 坐标原样；`createSanitizedSdkLogger({maxLength:200})` 260 个前缀边界零残片；bridge 180/200 边界零残片。旧生成 runtime 红基线 bridge 3/4 项红（`artifacts/self-check-204/fix-215a/30-ag-red-old-runtime.log`），重建后新测试 4/4 绿（`34-ag-green-new-email.log`），`path-redaction-vectors.test.ts` 全量 292 向量（含 d213-* 邮箱/非邮箱）bridge/显示/日志同源通过；`tests/path-redaction-vectors.test.ts` 注释同步 292。REQ-18 与绑定入档；`CHANGELOG.md` Unreleased 追加。

- `2026-12-24`（派单 207-C，AG-01..AG-07 根治，基线 dev `dc6cf0c` / v0.8.3，**未发版、仅推 origin dev、不改 main/tag/版本号**）：新增 REQ-17，并修订 REQ-02 验收场景 1（EMPTY_QUOTA 自 AG-03 起单次 fail-fast、不锁号、由单账号指数退避/下一轮推进确认选号，不再是读内 3 次盲重试）。① AG-01/X-01：`package.json` 精确 0.22.4、`npm install` 仅四包 `@getpaseo/{client,plugin,protocol,relay}` 0.22.4（lock resolved/integrity 同步、node_modules 四包实测 0.22.4）、生产依赖仍仅 client+ws；manifest `>=0.22.4`；`sync-gates --apply --repos antigravity-accounts` 同步本仓 check-docs/check-host-compile/local-daemon-connection 等；OVERVIEW 现时态 0.22.4，CHANGELOG 顶部新增 `### Unreleased`（check-docs 单版本史规则禁止在 OVERVIEW 保留 Unreleased 标题，故未发布记录落在唯一版本史 CHANGELOG），版本号仍 0.8.3。② AG-02：`server/paseo-client.ts` 在创建真实 lean SDK client 后立刻登记 `#client`，`dispose()` 任何 await 前同步置 `#disposed`、摘订阅并 `client.close()`（即时 reject 在飞 connect 清重连 timer），connect 返回前后及 client 创建前复查 `#disposed`；默认注入共享 `createSanitizedSdkLogger()` 到真实 0.22.4 `createLeanHostClient({logger})`（源码核实 config.logger 直通 DaemonClientCore），连接/重连成功 reset。③ AG-03：`server/quota-store.ts` 新增 `classifyQuotaReadRetry`，429/5xx/TIMEOUT/EMPTY/锁一律不读内重试，仅传输 reset/EOF 白名单与 BUSY 恰好一次 300–700ms 抖动重试；`managed-backend.ts` 新增 `parseRetryAfterMs`/`BackendError.retryAfterMs` 读取响应头，active/scheduled 退避取 max(指数, Retry-After)；`SCHEDULED_MIN_ATTEMPT_BUDGET_MS=10_000` 且 `scheduledMinAttemptBudgetMs` 可注入（仅 scheduled，剩余不足零请求标 DEADLINE/timeout 不记 readFailure）；`index.server.ts` 新增 `FRESH_QUOTA_VERIFY_TIMEOUT_MS=8_000` 与 `createBoundedFreshQuotaFetcher`（显式 AbortController 定时 abort）并接线 `fetchFreshQuota`。④ AG-04：QuotaStore `onRead` 只交付最终结果（中间尝试仅留 attemptEvents/onAttempt 统计与广播），新增 `server/quota-read-log.ts` 稳定键首条+每第10条+10min心跳附 suppressed/total，真实成功/重试成功一条 info recovered 汇总并按账号清零；index onRead 接 `quotaReadLogger.record`。⑤ AG-05：`server/transaction.ts` 新增同步 reservation token，#reserve 于各入口首个 await 前占槽、失败 finally 释放、成功后 `#startJob(fn,token)` 原子交接；`#startJob` 改 `Promise.resolve().then(fn)` 先赋 `#job` 再运行；skip 持 token 至落定并重验事务，markSessionReloaded 同纳，maybeAutoRecover 冲突让位、手动入口明确拒绝。⑥ AG-06：`server/account-provider.ts` refreshQuota 改上限 5 的有界并发 worker pool，每账号独立 AbortController 且预算 `min(perAccountBudgetMs, deadline-now)`，按原 index 稳定返回，超时/失败各自 stale。⑦ AG-07：新增 `server/telemetry-channel.ts`，index 新增 `emitPluginLog`（info→console.info stdout；error 分支 `sanitizeLogText(...).slice(0,300)` 保持 C2 静态漏斗；warn/error→stderr），election 门禁与行字节格式不变，auto-continue/open-retry/host-health 按成功/中性 vs 失败/中止/熔断分级；`runtime/agy-bridge.mjs`/共享母版未手改。**先红后绿证据**（`artifacts/self-check-204/fix-207c/`，不入 Git）：AG-01 在 dc6cfc zip 副本 `ag-red-ag01-sdk-alignment.log` 2/2 红（pin 实 0.22.3 期 0.22.4；底线实 >=0.22.2 期 >=0.22.4）；AG-02 `ag-red-ag02-sdk-client-run2.log` 2/2 红（旧 dispose 1515ms 超时死锁；logger reset 缺失；run1 为测试端口夹具自身问题如实保留）；AG-03 `ag-red-ag03-quota-retry.log` 4/4 红（429 实际 3 次期 1；Retry-After 未实现；bounded fetcher 缺失；预算不足仍调用）；AG-04 `ag-red-ag04-quota-read-log.log` 4/4 红（新模块缺失/旧 onRead 每尝试 warn）；AG-05 `ag-red-ag05-transaction-singleflight.log` 3/3 红（旧 reservation 不可见、并发入口未拒）；AG-06 `ag-red-ag06-refresh-quota-concurrency.log` 2/2 红（并发 actual1 expected5、信号数 actual3 expected5）；AG-07 `ag-red-ag07-log-channels.log` 2/2 红（模块缺失/旧 warn 接线）。定向转绿：AG-01 2/2、AG-02 2/2、AG-03 4/4、AG-04 4/4、AG-05 3/3、AG-06 2/2、AG-07 2/2；受影响既有 quota/election 批次 133 例先 116 通过/13 失败/4 取消，按新契约合法同步后 133/133 绿；中间全量单测 1638 例仅余 2 红（AG-01 文档待写、C2 `console.error` 静态漏斗）均已修复，最终全套门禁实测见本条末尾。合法同步旧测试锁定（非削弱）：quota-refresh/quota-backoff/host-health/election/election-observability/election-budget/auto-switch-chain/verification-backoff/election-log-dedup 断言按新分类/终态日志/stdout info 契约更新，压缩预算夹具显式 `scheduledMinAttemptBudgetMs:0` 保留 deadline 截断覆盖。全套门禁最终实测（2026-12-24，最终代码内容，经 suite-lock ag-207c 串行锁，日志位于 `artifacts/self-check-204/fix-207c/ag-green-ok-*.log`，不入 Git）：`npm run typecheck` exit0；`npm run build:check` exit0（host=0.22.4 installedSdk=0.22.4 compileMs=10608，UI contract 8 文件 clean）；`node scripts/check-host-compile.mjs --managed-install` exit0（真实 npm ci --omit=dev added 11 packages，host=0.22.4 installedSdk=manifest-build managed-install=manifest-build compileMs=31610）；`node scripts/embed-runtime.mjs --check` exit0 零差异；`node scripts/check-requirements.mjs` PASS active=17 bindings=181 uiReal=2；`node scripts/check-docs.mjs` PASS pin=0.22.4 version=0.8.3 history=CHANGELOG.md；`node scripts/check-log-sanitize.mjs` PASS files=43 sanitizers=6；完整 `npm test` exit0：主单测 1638 tests / 1636 pass / 0 fail / 2 既有平台 skip（73.2s），`test:ui-structure` 18/18 pass，真实浏览器 `verify:ui` 7/7 pass（`ag-green-ok-npm-test.log`）；`node scripts/sync-gates.mjs --check --repos antigravity-accounts` PASS 1 repo aligned exit0；`npm ls --omit=dev --all` 与 node_modules 四包 0.22.4 取证见 `ag-green-ok-deps-alignment.log`。曾因门禁串行脚本相对路径写错产生的 `ag-green-*` 失败占位日志原样保留，不入 Git；修正后 UTF-8 正式绿日志统一 `ag-green-ok-*`。
- `2026-12-23`（派单 154-C / v0.8.3 测试补丁，基线 dev `3386a57`，仅测试/文档、不改生产 runtime）：新增 REQ-16。按 `runtime/agy-bridge.mjs:1069-1084` 核实契约：terminateChild 立即 proc.stdin.end + proc.kill，2000ms 后若仍无退出结果再 SIGKILL，close 异步清定时器/日志，调用点不等待旧进程从进程表消失；没有长期存活证据。`tests/open-model-config-retry.test.ts` 新增 `PROCESS_EXIT_WAIT_MS=3_000`（2s 兜底+1s 回收余量）与硬截止轮询 `waitForPidExit`，把场景1:148、场景6c:372、场景9b:457 三处同步 `!pidExists` 改为 `await waitForPidExit`；全仓仅此三处测试同步断言。正常全套该文件经 suite-lock exit0 15 pass/1 既有 Windows skip/0 fail（60.90s，`green-v083-bounded-exit-open-model-config-retry.log`）。反证：隔离 sabotaged copy 令 terminateChild 直接 return，不关 stdin 不 kill，场景1按3s硬截止失败并报 PID 在3000ms仍存活（exit1，`red-leak-proof-v083-sabotaged-terminate.log`），证明仍能抓真实泄漏；仓库 runtime 未改。
- `2026-12-23`（派单 154-C / v0.8.3，公司-笔记本 v0.8.2 安装失败根因修复，基线 dev `bb4e76a` / 已发 v0.8.2，仅推 dev 后走正式发版）：新增 REQ-15。根因：v0.8.2 `paseo-plugin.json` 的 `build` 第二项 `["node","scripts/embed-runtime.mjs"]` 在用户机 `paseo plugin update` 时执行，`scripts/embed-runtime.mjs` 顶层 `import { stripTypeScriptTypes } from "node:module"` 在系统 Node v20.19.0 不存在导致安装失败；生成物 `runtime/private-text-redaction.mjs`、`server/runtime-assets.generated.ts` 本已入库并由 `--check` 守护。修法：`paseo-plugin.json` build 只保留 `[["npm","ci","--omit=dev"]]`；生成脚本/运行时/嵌入资产不改，不加 Node 兼容分支。新增 `tests/install-build-manifest.test.ts`：v0.8.2 清单先红（actual 多出 `node scripts/embed-runtime.mjs`，`red-baseline-v0.8.3-install-manifest.log`），改后新测试+现有 runtime-assets 4/4 绿（`green-v0.8.3-install-manifest-and-runtime-assets.log`）。官方 Node v20.19.0 zip SHA-256 核对后解压于 `fix-154/node20-v20.19.0/`；在 `fix-154/v083-node20-proof-1797997429829/checkout` 干净副本按新清单以 Node20/npm10.8.2 实跑 `npm ci --omit=dev` exit0（16.09s，生产依赖 @getpaseo/client0.22.3/ws8.23.2/zod4.6.7，dev 未装）；同 Node20 真实动态加载 `runtime/private-text-redaction.mjs` 调用成功，并真实启动 `runtime/agy-bridge.mjs` 完成 initialize/session/new/session/prompt 三帧往返、stderr 空、退出码0（`node20-build-proof-result.json`、`node20-runtime-proof-result.json`）。母版 `scripts/check-host-compile.mjs` 未在本仓改，建议写入报告。全量门禁与发布结果见 `report-154-c.md` 第十节。
- `2026-12-23`（派单 154-C 独立补修，open-retry 尝试计数，基线 dev `3c81116` + C-01 `f1b394f` / v0.8.1，仅推 dev 不发版）：新增 REQ-14。`runtime/agy-bridge.mjs` 删除 `startOpenRetryBackoff` 中退避前的 `st.attempt += 1`，仅在退避定时器实际调用 `spawnAgyChild()` 后递增；`rem <= 0` 直接结算时保持实际拉起次数。读取点核对：初始 `attempt:1`；`openRetryCanRetry` 的 `<=maxRetries`、`openRetryBackoffWaitMs` 的 `backoffMs[attempt-1]`、`retry` 日志的当前已失败尝试序号均不变；`recovered`/`failed` 事件与错误文案按实际计数。`tests/open-model-config-retry.test.ts` 新增场景5c：用 `tests/helpers/virtual-clock-preload.mjs` 进程级虚拟时钟，初始降级并进入 3000ms 真实退避后推虚拟时钟至预算终点，旧代码红在错误文案不是“已尝试 1 次”（实际虚报 2 次），修复后只拉起 1 个子进程、文案“已尝试 1 次”、`failed.attempt=1`；子例 b 正常重试 `maxRetries=1` 仍拉起 2 个子进程并报“已尝试 2 次”。红/绿日志 `artifacts/self-check-133/fix-154/evidence-c/red-baseline-154c-openretry-backoff.log`、`green-154c-openretry-backoff.log`；修复后完整 `tests/open-model-config-retry.test.ts` 15 pass / 1 既有 Windows SIGTERM skip / 0 fail（65.48s）；`npm run generate:runtime` 重新嵌入并经 `embed-runtime.mjs --check`、`node --check runtime/agy-bridge.mjs`；`typecheck` PASS。场景5c 绑定见 REQ-14。
- `2026-12-23`（派单 154-C，C-01 终审阻塞缺陷修复，基线 dev `3c811169151e90868fe6f23dbbe27e1461623cfb` / v0.8.1，仅推 dev 不发版）：新增 `tests/audit-145-ready-settlement.test.ts` 9 例绑定 REQ-10。根因：`lastSwitch` 通知原只在 `#reloadAndVerify.settleSuccess()`，而 `#handleIncompleteReload` 的账号健康自动隔离、部分恢复自动隔离与 `skipUnverifiedRecovery()` 三处直接写 `phase:"ready"` 后只触发续跑，未写成功事实，直到重启 `initialize()` 才补写。修法：抽出唯一 `#settleSwitchSuccess`（全部四个出口经它：确认事务仍是当前未销毁未结算事务 → `setGate(false)` → 持久化 `ready` → `save` 成功后才 `#notifySwitchSucceeded` → `#triggerResumes("all")`），原各出口 `detail`/`outcomes`/续跑范围/返回值不变；全文件仅该函数一处写 `phase:"ready"`（源码约束测试去注释后正则计数唯一，类型比较不算）。`saveRecovery` 与成功落定统一经 `#saveTxIfCurrent` 在 `StateStore.update` 原子回调中核对 disposed/事务 id/非终态，并读回确认；保存抛错不写事实不续跑，事务被替换/已销毁时放弃且不覆盖新事务、不写事实不续跑。回调抛错/守卫写盘失败由既有通知与 writer 降级，不影响已成功切号与续跑；重启 `initialize` 按 id 幂等不刷新 `at`、不重复发送。先红后绿：旧代码新增 9 例中 7 红（OUT-1/2/3、FAIL-1 轨迹走到错误 ready、STALE-1 旧落定覆盖替换事务、RESTART-1 首次无事实、READY-1 匹配 4 处写），红基线 `artifacts/self-check-133/fix-154/evidence-c/red-baseline-154c-ready-settlement.log`、修复后绿 `green-154c-ready-settlement.log`（9/9）。另用待发 `session-workbench a1dbfe8` 真实 `createSwitchGuard().observe/lastSwitch/status` 实测三出口落盘：新编号 `id-changed` 各恰好 1 次，全部 `settled` 携带同一新编号，按待发引擎仅空闲且编号变化才应用一次判定逐出口应用次数=1（部分恢复隔离与手动跳过的续跑阶段会产生同编号重复 `settled`，不重复应用）；证据 `probe-sw-reader-154c-result.json`。全量门禁由 `release.mjs` 串行执行。
- `2026-12-23`（派单 152-A 前置测试去抖动，基线 dev `739ab1b` / v0.8.1，测试改动并同步风险记录、仅推 dev）：`open-model-config-retry.test.ts` 场景5 b) 原用真实墙钟 budget1000ms + 真实子进程冷启动，bridge 在调度退避时已把 `st.attempt` 计为 2，而 fake 计数文件要等新 Node 子进程启动到模块顶层才写入；负载下出现 bridge 报“已尝试 2 次”而 fake 文件仍为 1。新增 `tests/helpers/virtual-clock-preload.mjs`（仅 `AGY_TEST_CLOCK_FILE` 时生效）与 fake 的显式推进钩子，b) 改用测试虚拟时钟：attempt2 已启动并写计数、收到私有 open 后把虚拟 now 推进到 `startedAt+budget` 再响应降级，bridge 剩余预算 0 快失败；全部原断言保留。生产 runtime 未改；`typecheck` PASS、场景5 定向 PASS、`open-model-config-retry.test.ts` 全文件 14 pass/1 既有 Windows skip/0 fail。另产品边界待主控裁决（未修）：`startOpenRetryBackoff` 先 `st.attempt += 1` 再等退避定时器；若定时器被事件循环拖延到预算已过，`rem <= 0` 分支不 `spawnAgyChild()` 却仍按 `st.attempt=2` 报告“已尝试 2 次”（实际仅启动 1 个），属尝试计数误报风险，不影响预算不超支/不重复拉起安全行为；本次原失败未打印 `failed.reason`，不能唯一归为此路径。完整套件按主控安排暂缓。（上述尝试计数误报已由派单 154-C 独立补修：`st.attempt` 仅在真正调用 `spawnAgyChild()` 时递增，见文首变更记录与 REQ-14。）
- `2026-12-23`（派单 152-A 前置，基线 dev `aeab6fe` / v0.8.1，仅推 dev 不发版）：`package.json` 既有 `@getpaseo/client`（dependencies）、`@getpaseo/plugin`（devDependencies）精确升 `0.22.3`，`package-lock.json` 同步（`@getpaseo/protocol`/`relay` 随锁到 `0.22.3`）；`paseo-plugin.json` 的 `requirements.paseo` 保持 `>=0.22.2`（无新接口依赖）；`OVERVIEW.md` 现时态 SDK 叙述更新，历史实测/源码出处/变更记录全部保留。未改业务代码、版本号或母版脚本；本阶段只跑 typecheck、本机 0.22.3 宿主 build:check、check-docs 并按主控安排暂不跑完整套件/不发版。
- `2026-12-23`（派单 152-B，R59/R60，基线 dev `2b5e2f9` / v0.8.1，仅推 dev 不发版；主控范围调整：A 0.22.3 对齐暂缓）：新增 REQ-13。`server/wincred.ts` 识别真实助手 `status=unavailable` + 白名单诊断 `win32=1312` → `SESSION0_UNAVAILABLE`/`win32Code` + 只读 `credentialAccess`，仅成功实际探测或其他真实错误清空，失败负缓存保留结构化字段并沿用原退避/日志节流；`shared/credential-access.ts` 固定文案/结构化视图，`shared/contracts.ts` 新增可选 `credentialAccess` 与 `quotaAutomation.status="paused-credentials"`；`server/credential-access.ts` 动作分类/守卫/竞态映射，`index.server.ts` 快照、自动恢复与自动切号门控、control 手动凭据动作同一拒绝原因、恢复自动解除；`client/view-state.ts credentialAccessNotice` + `client/accounts-screen.tsx` 顶部固定提示与自动切号“已暂停 · 无法读取凭据”。先红后绿：旧代码新增单测/纯函数 12 例多项红（旧实现把带 stderr 的助手替身判成 INVALID_RESPONSE、结构化字段/模块缺失、快照丢弃未知字段、旧 UI 10s 内无提示超时），证据 `artifacts/self-check-133/fix-152/logs/ag-red-session0-unit.log`、`ag-red-browser.log`（不入 Git）；修复后定向 12/12 绿 + 真实浏览器新增用例绿，桌面 1280×900 与移动 390×844 截图 7 张留存。既有 AG-01 退避/节流与全部旧断言零削弱；`tests/runtime-assets.test.ts` 最小 checkout 夹具仅补拷贝 wincred 新增的共享依赖 `shared/credential-access.ts`（加载闭包完整，无断言削弱）。
- `2026-12-23`（派单 145-A，design-goal-state-machine 四点五节第 9 条 R56 切号事实，基线 dev `b6daed8` / v0.8.1，只写本仓、仅推 dev 不发版）：REQ-10 增补第 6 条。`switch-guard.json` 新增可选 `lastSwitch:{id,at}`（事务编号+完成时间，零账号信息，旧字段/version 1 不变）；仅切号事务账本成功落定 `ready` 且原始账号与最终账号不同才由 `onSwitchSucceeded`→`SwitchGuardWriter.recordSuccessfulSwitch` 写入，手动/自动均覆盖，失败/取消/recovery 关闸/续跑落定/同账号重新登录不更新；writer 读回旧事实并在 update/心跳/dispose 原样保留，同 id 幂等。
- `2026-12-22`（派单 143-A AG01，audit-142-z1 §3.2 必修，基线 dev `2ee6959` / v0.8.1，仅推 dev 不发版）：`statusUpdates` 服务端订阅不再经 async `wrapPluginHandler`（旧路径宿主 Promise 微任务解析 undefined → 立即 `close`/abort → pushLoop 见 aborted 返回、实时快照 0 送达）。`server/rpc-boundary.ts` 新增 `wrapPluginSubscription`（同步原样返回清理函数/undefined，同步抛错经 `sanitizeRpcError` 脱敏）与 `wrapPluginContractHandler`（`"event" in contract` 选同步、否则既有 async）；`index.server.ts` `handleSanitized` 改用契约路由，将 `accounts.status` 处理器抽为可注入导出的 `createStatusUpdatesHandler`（推流语义不变，显式同步返回幂等清理函数：删订阅者+清 keep-alive 定时器）。新增 `tests/subscription-boundary-ag01.test.ts` 7 例 + `tests/host-doubles/plugin-subscription-handlers-0222.ts` 忠实真实 0.22.2 生命周期替身；另以解包真实 `subscription-handlers.js` 驱动行为探针。先红后绿：旧代码探针 `result → subscription.closed`、0 快照；新增测试模块因导出缺失红；修复后定向 7/7 绿 + 真实模块探针 GREEN（持续 4 帧、释放后 0 帧、清理恰 1 次）。REQ-07 增补验收场景 4 并绑定 7 条，REQ-11 增补验收场景 7。证据 `artifacts/self-check-133/fix-143a/`（不入 Git）。
- `2026-12-22`（派单 137-A，R46 集中根治，audit-136-z1 §3.1 立项，基线 dev `15855d0c` / v0.8.1，仅推 dev 不发版）：新增 REQ-12。① S1：`tests/browser/ui.test.mjs` after() 移植 session-workbench SW-01 有界收尾（新增 `tests/browser/teardown.ts`：每步 5s 超时帽 + SIGKILL 兜底 + closeAllConnections + 故障隔离，诊断 home 归一 ~ 经 sanitizeLogText 限长），根治负载下浏览器意外退出/keep-alive 连接致 verify:ui worker 永久挂起。② S2：新增 `tests/bounded-wait.ts` `waitForCondition`（完成/超时必清 interval），替换 `quota-review-rework.test.ts` 两处无界 setInterval joiner 等待（aborted 用例不再留残留句柄）；`package.json` test 补 `--test-timeout=120000`（卡死用例快失败，显式用例超时保留）。③ C1：`requirements.paseo` >=0.22.2（母版 137-M REQUIRED_PASEO 对齐，sync-gates --apply 同步门禁与共享连接模块）。先红后绿：旧代码 S2-W1 wiring 红 + S1 import 红 + 覆盖探针 6 项红 + 残留句柄实证红 + 无界收尾 watchdog 挂起实证，落盘 `artifacts/self-check-133/fix-137a/red-baseline-ag.log`（不入 Git）；修复后全门禁绿 + verify:ui 5/5，quota-review-rework B1 既有断言零削弱。
- `2026-12-22`（派单 134-C，AG-01 必修 + AG-02 建议，audit-133-g1 立项，基线 dev `ec77786c` / v0.8.1，仅推 dev 不发版）：新增 REQ-11。① AG-01：`server/wincred.ts` readEmail 增加失败负缓存与有界指数退避（默认 [15,30,60,120,300]s，构造参数 readFailureBackoffMs 可注入），退避窗内 !force 不拉起凭据助手、抛带 fromFailureCache:true 的 WinCredError 缓存错误（保留原 code），force 始终穿透，成功/invalidateCache 立即清零；`index.server.ts` 新增 createTickReadEmailReader 节流门并接线 runTick（缓存命中静默沿用 activeEmail，实际探测失败仅首条+每第 10 条脱敏 console.error 附累计次数，恢复 1 条脱敏 console.info 归零）；`server/switch-guard.ts` #warn 同型首条+每第 10 条节流，#writeAtomic 成功清零并记 1 条恢复提示。② AG-02：open-model-config-retry 加速初始化超时用例注入 500→2000ms（生产默认 10s 不变，消除并行负载假红）。先红后绿：旧代码 5 红（B1 拉起 25 次无界、W3 25 条 warn、B2 导出缺失/接线缺失）落盘 `artifacts/self-check-133/fix-134c-ag-dsh-sw/red-baseline.log`（不入 Git）；修复后相关 38/38 绿，连续 3 次完整 npm test 0 失败。既有 wincred/r37/C2 脱敏漏斗断言零削弱。
- `2026-12-22`（派单 140-A，AG-R1，R46 终审 audit-138-z1 立项，基线 dev `b7c84c7` / v0.8.1，仅推 dev 不发版）：主目录路径脱敏漏斗与边界统一收口——error-log.ts 新增 redactHomePath（母版同构复用，不改母版同步文件）并入 sanitizeLogText；maskEmails 语义不变；switch-guard/transaction/wincred/index.server 全部自由文本错误出口升级 sanitizeLogText（quota-suspect 修复 slice 先于掩码顺序缺陷）；新增 server/rpc-boundary.ts 统一包装全部 4 个 RPC 注册（取消类透传、name/code/固定文案保留、store 原始错误不改写；control 既有路径守卫保留幂等）；agy-bridge.mjs redactDiagnostic/sanitizeLogText 增自包含 redactHomePaths 并再生成 runtime-assets.generated.ts。wiring 测试升级锁定更强漏斗（sanitizeLogText+限长+home 规则在位，断言强度不降）。先红后绿：旧代码 7/8 红（漏斗变体/跨帽残片/error.log 面板/switch-guard warn/RPC 结构性/bridge 转译错误/bridge stderr 全部真泄漏，1 条 store 源证明恒绿）落盘 `artifacts/self-check-133/fix-140a/red-baseline-ag.log`（不入 Git）；修复后契约 10/10 绿 + 全套门禁绿。REQ-11 增补验收场景 5 与 11 条绑定。

- `2026-12-21`（派单 120-B，AG-01～AG-06、G1-MASTER-04 与 SDK 0.22.2 对齐，audit-117-g2 立项，基线 dev `7be518f5` / v0.8.0，仅推 dev 不发版）：① AG-01：`server/switch-guard.ts` 仅活动态（`active || gateBlocked || quotaWaiting`）允许 30s 心跳保鲜 `updatedAt`（非活动态仅变化落盘使 90s TTL 生效），`deriveSwitchGuardState` 支持 `suppressIdlePendingResumes`，`index.server.ts` 在 `autoSwitchEnabled===false`、`current-state-unverified`、退避期三条非活动路径抑制误导等待名单。② AG-02：`@getpaseo/client`、`@getpaseo/plugin` 精确升至 `0.22.2` 并同步 lockfile，`requirements.paseo` 保持 `>=0.22.0`。③ AG-03：彻底移除 `OVERVIEW.md` 残留 `### Unreleased` 并收敛现时态契约，未发布变更移入 `CHANGELOG.md` 顶部 `## Unreleased`。④ AG-04：`index.server.ts` 普通回合/常规轮询遵循 `respectReadBackoff: true`，`runTick` 经 `runBoundedActivePoll` 注入 18s 有界 `AbortSignal` 并在长轮询后刷新 `sessionsCache`。⑤ AG-05：`server/quota-store.ts` `refreshAll("scheduled")` 已退避账号不入 `retryQueue`、≥3 不同账号 500 触发波次级快失败降重试；`sampleCandidatesForElection` 退避窗带缓存候选 3s 短等待 + 健康第一梯队就绪后 8s 收尾宽限。⑥ AG-06：`AccountProvider` `refreshQuotaShared` 增加可选 `signal?: AbortSignal`，超时即 abort waiter。⑦ G1-MASTER-04：清理 `server/paseo-client.ts` 与 `tests/paseo-client-ipc.test.ts` 中 `readLocalCredentialText`/`readLocalCredentialSafe`/`legacyLocalCredential`/`local-credential`/`sockPath` 残留。红基线落盘 `artifacts/self-check-0222/fix-120-b/red-baseline.log`（不入 Git）。

- `2026-12-21`（派单 109-B，F2 必修 + F4 建议根治，audit-108b 立项，基线 dev `7080da18` / v0.7.20，仅推 dev 不发版）：REQ-10 增补。① F2：`server/transaction.ts` 新增确定性纯函数 `isSyntheticGoalResumeText`（双行精确前缀，去前导空白/BOM），`#recordBlockedPrompt` 改为 messageId 前缀主判别 + 文本兜底双判别（matchedBy 脱敏日志），根治时间线未落定/读取失败/无未消费匹配时合成续跑漏入闸门补发队列导致切号后重复续跑的真實时序竞态；新增 3 条最坏时序对抗 + 1 条防误伤回归（人工消息/口头引用前缀提问/五类权威通知照常登记），跨插件契约由 sw prompt.test.ts 锁死。② F4：`server/switch-guard.ts` SwitchGuardFile/State/StateInput 新增可选布尔 quotaWaiting（version 1 兼容），derive 仅全耗尽 wait + 闸门开 + confirmed 待续跑为 true，update 去重签名纳入、dispose 写 false；`index.server.ts` refreshSwitchGuard 传入选举 wait/exhausted 判定，clearDecision 与 lastDecision 更新处零延迟刷新。新增 S4/G5 写侧回归；G1/G4/S1 既有 deepEqual 按新字段契约同步（全部既有断言语义保留，非削弱）。先红后绿：旧代码 5 红（B3a/b/c + S4 + G5），证据 artifacts/wave6/fix-109b/red-baseline.txt（不入 Git）。读侧诚实展示由 session-workbench REQ-23 承接（同派单）。R34（REQ-09）与 R37 既有行为零回归。
- `2026-12-21`（派单 107-C，R37，基线 dev `6f03947f` / v0.7.20，仅推 dev 不发版）：新增 REQ-10。① 新增 `server/switch-guard.ts`：SwitchGuardFile 契约（version 1，仅协调状态零凭据）、deriveSwitchGuardState 纯函数（wait 全耗尽/未确认通知不卡死）、SwitchGuardWriter 原子序列化写入（renameAtomic 复用、心跳节流、失败降级脱敏 warn、dispose 写 idle 释放态）；② `server/transaction.ts` 新增 isResuming/pendingResumeAgentIds getter，#startJob/processResumes 起落与 reconcileQuotaNotices 确认补 onChanged 刷新，#recordBlockedPrompt 跳过合成 goal-continue/goal-relay（ack spool+脱敏日志，人工与其余目标动作消息完整保留）；③ `server/runtime-broker.ts` 新增 allowedAgentIds 只读面；④ `index.server.ts` 接线 setGate/onChanged/runTick 心跳刷新与 cleanup dispose。目标引擎侧暂缓与落定按需续跑由 session-workbench REQ-23 承接（同派单）。先红后绿：红基线（新测试模块缺失红 + 旧代码盲目登记合成续跑行为红探针）落盘 artifacts/wave5/r37-switch-goal/red-baseline.txt（不入 Git）。R34（REQ-09）软额度出错态与实测确认行为零回归。
- `2026-12-21`（派单 106-C，R34，基线 dev `6b933b2d` / v0.7.20，仅推 dev 不发版）：新增 REQ-09。① runtime/agy-bridge.mjs 软额度 end_turn 同步转译为 -32042 脱敏 JSON-RPC 错误（QUOTA_NOTICE_ERROR_CODE/toQuotaNoticeErrorFrame），外层跳过续跑判定直接输出、内层自动续跑经 frame.error 分支以结构化错误结算外层，全文件横扫无绕过出口；② index.server.ts 导出 BRIDGE_QUOTA_NOTICE_ERROR_CODE/isBridgeQuotaNoticeFailure，isExplicitQuotaFailure/isQuotaSuspectFailure 排除该码，agent.turn.after 优先登记未确认 quota-notice 并强制活体 polling（IPC 丢失兜底、幂等去重）；③ server/transaction.ts 系统审计五条路径后确认两处真实竞态缺口并以统一保护集 #quotaProtectedIds 根因修复（live 过滤/#pruneInactiveTxIds/#reloadAndVerify 三处同口径：未确认 quota-notice 会话不误裁剪、桥接脱离仍纳入重载集合）。先红后绿：红基线 10 红（桥接 3+门控 5+事务 2）落盘 artifacts/wave5/r34-ag/red-baseline.txt（不入 Git）；跨仓只读核验 paseo-island-reporter/session-workbench/dsh-orchestrator 均无需改代码。REQ-02 的切号续跑语义不变，REQ-09 为其软额度出错态前置与恢复闭环。
- `2026-12-20`（派单 104-Rel-B 续做，R31，基线 dev `66afc81` / v0.7.19）：同一区域二次复发的 Windows 原子 rename 瞬时锁根治（v0.7.19 wincred EBUSY / 本轮 wincred prepare stage EPERM，Defender/NTFS 瞬时文件锁）：`server/runtime-paths.ts` 新增共享原语 `renameAtomic`（仅 win32 对 EPERM/EACCES/EBUSY 按 [25,50,100,200,400]ms 有界退避重试，共 6 次尝试、总等待 ≤775ms；非锁错误与非 win32 立即抛出/单次调用；达上限原样重抛原始错误对象），统一改调 server/ 下全部 6 处 `await rename(...)`（stageRuntimeFile、wincred 助手重建、bootstrap-tools atomicWriteFile 与可执行文件替换、state #writeAtomic、blocked-prompts spool），清理不再使用的 rename 导入。新增确定性单测 `tests/runtime-paths.test.ts`（注入 renameFn + 零延迟 sleepFn，先红后绿，红基线落盘不入 Git），绑定 REQ-04/REQ-08。对应提交：dispatch 104-Rel-B 续做 dev 修复。
- `2026-12-20`（派单 100-C，R31，基线 dev `133ae1c` / v0.7.19，仅推 dev 不发版）：① AG-1 选举预取并发 2→5（quota-store.ts ELECTION_CONCURRENCY），慢时段 5 候选一波完成，stagger/预算/单飞/缓存/取消语义零改动，新增波次回归（先红后绿：旧并发 2 三波 offsets 0/258/1014/1262/2021ms 红 → 并发 5 单波 ~2000ms 绿）。② AG-2 新门禁 G1-12 检出的真实未脱敏出口根治：agy-bridge.mjs 顶层 catch process.stderr.write 接入自包含 sanitizeLogText（邮箱/Bearer/Google 令牌/URL 凭据/密钥键值/长秘密串先脱敏再限长 200），真实进程级注入回归先红后绿；全文件横扫确认无其他裸错误出口；runtime-assets.generated.ts 同步再生成并通过 embed --check。③ L-5 manifest 底线 >=0.21.5 → >=0.22.0（四机统一 0.22.1；本仓生产代码无 <0.22.0 降级分支，横扫确认），OVERVIEW 现时态底线同步；G1-14 共享 local-daemon-connection.ts redactAndCapLog 严格限长经 sync-gates 母版同步。REQ-01/REQ-02 增补验收场景并绑定新测试。
- `2026-12-20`：首次建立需求档案（依据 requirements-spec.md 与 AGENTS.md 新增约束）。新增 REQ-04（G3-01 unhandledRejection 全量根除）、REQ-05（G3-04 hostProblem 永久/瞬时区分）、REQ-06（G3-05 Windows 令牌文件 ACL 收紧）；REQ-03 增补 G3-02 并发串行化验收与测试绑定；REQ-01/02/07 为历史需求忠实还原（待用户核对）。对应提交：dispatch 51-C dev 修复（G3-01/02/04/05/06 + G3-06 测试非 ASCII tmpdir 健壮性）。
- `2026-12-20`（派单 65-C）：新增 REQ-08（R2-G3-01 quota-stop 登记持久 spool 与恰好一次重放，与闸门 spool 同型复用）；修订 REQ-05 原始需求与验收场景 3（R2-G3-02 辅助端点启动失败纳入独立有界重试，保持不降级 launch 管理语义），绑定 tests/provider-start-retry.test.ts 与 tests/quota-stop-spool.test.ts。对应提交：dispatch 65-C dev 修复（R2-G3-01/02）。
- `2026-12-20`（派单 82-A）：L1 根治——移动端设置入口与桌面全屏路由解耦（新增 AccountsSettingsScreen 自动高度 View，宿主 PageLayout 负责滚动；AccountsScreen 保留自身 ScrollView），结构/注册测试中锁定旧缺陷设计的断言按派单契约修正（非削弱）；新增真实无头浏览器 DOM 渲染 + 真实点击 E2E（tests/browser，仅 devDependencies 引入 playwright-core + react-dom，系统 Edge 无头回退），REQ-01 补齐 UI 真实 E2E 与设置入口布局契约绑定（验收场景 3），REQ-07 补齐离线/缓存降级 UI 绑定（验收场景 3）；verify:ui 串入 npm test。对应提交：dispatch 82-A dev 修复（L1 + G1）。
