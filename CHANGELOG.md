# 更新日志

## Unreleased

- **R240（`D-A1` WinCred 邮箱缓存 TTL 与单飞优化 + `D-A2` 冷空闲归位负向缓存 15min 复用 + SDK `0.23.1` 对齐，分支 `feat/r240-ag-cache-0231`，基于 `origin/main == origin/dev == v0.10.0^{commit} == ba68baa53a25e802416544da0a71717198a49e9c`，隔离克隆 `artifacts/work-r240-ag/repo`，`package.json.version` 保持 `0.10.0`，仅推功能分支，不发版、不打 tag、不推 `main`/`dev`）**：
  - **`D-A1` 正向邮箱缓存 TTL 15s→120s 且写后零陈旧**：`server/wincred.ts` `readEmail` 正常正向成功缓存 TTL 放宽至 `120_000ms`（覆盖 30s 常规 tick，消除每轮 tick 必过期穿透）；`writeAccount` 仍先 `invalidateCache()` 并在 `verified` 后强制 `readEmail({force:true})` 刷新。新增 `#cacheEpoch` 代际与 `#readInFlight` 单飞：正常/`force` 并发调用共享同一在途 Promise，只拉起一次助手、结果一致；并发失败共享同一拒绝且只记一次失败退避。`invalidateCache()`/`writeAccount()` 递增代际并脱离旧在途读取，`writeAccount()` 在启动时与写入助手返回后（成功或失败）各轮换一次代际，写入期间并发启动的旧凭据读取同样被脱离、写后强制刷新绝不合流到旧观测；成功缓存、失败退避、`credentialAccess` 的结构化写入仅在代际仍匹配时生效——写前或写入期间发出的旧读取迟到返回只回给原调用方，绝不回填或覆盖新缓存/退避/会话态。
  - **`D-A1` tick 有界等待（显式切号/写入保留默认超时）**：`readEmail` 新增可选调用方等待上界 `timeoutMs`（`#awaitWithin`），超时抛 `WinCredError UNAVAILABLE stage=timeout action=read timeout=<n>ms` 且不取消/不重复底层单飞进程，真实助手仍受既有 `helperTimeoutMs=10_000` 约束并正常写正向缓存或失败退避。导出 `TICK_EMAIL_READ_TIMEOUT_MS=3_000`，`createTickReadEmailReader` 以 `{force:false, timeoutMs:TICK_EMAIL_READ_TIMEOUT_MS}` 读取，常规 tick 不再被单次 10s 助手超时同步拖住；显式切号/写入等 `force` 路径保持完整默认超时与 `force:true` 穿透。失败指数退避表 `[15,30,60,120,300]s`、`fromFailureCache`、Session 0 结构化阻塞、自动恢复与 tick 恢复日志/首条+每第 10 条节流全部不变。
  - **主控授权的 TTL 既有测试同步（零削弱）**：`tests/wincred.test.ts`、`tests/wincred-backoff.test.ts`、`tests/credential-session0.test.ts`（R59-B1 与 R240/R59-S2/R59-E3 标题同步 120s）、`tests/tick-read-email-throttle.test.ts` 的时钟推进改为 `119_999ms` 仍命中缓存/不误报、`+1ms` 累计 `120_000ms` 即 TTL 到期必须真实探测并触发 Session 0 阻塞；`wincred.test.ts` 还覆盖 30s 常规 tick 命中。写后立即失效刷新、失败退避、`force:true` 穿透、Session 0 结构化阻塞、恢复日志计数等既有断言全部保留。
  - **`D-A2` 冷空闲归位负向 keep 15min 新鲜缓存复用（含 R1 终审收口）**：新增纯状态守卫 `server/cold-reclaim-cache.ts`（`ColdReclaimNegativeCache`、`isColdReclaimNegativeKeep`、`coldReclaimRosterFingerprint`、`hasUnsampledStandbyCandidate`、`COLD_RECLAIM_NEGATIVE_CACHE_TTL_MS = STANDBY_CACHE_MAX_AGE_MS = 900_000`，不新增用户配置项）。仅缓存冷归位 live 评估得出的负向 `keep / cold-idle-reclaim-not-worthwhile`；正向 switch/wait/其他 keep 不缓存并 `clear()` 旧条目；条目绑定当前账号、缓存内部失效代际 `generation` 与完整账号名册指纹 `rosterFingerprint`（稳定排序 SHA-256，覆盖全部非 `quota` 元数据含未知授权字段，忽略易变配额读数，新增/删除/重授权/状态变化均改变）。`clear()` 统一递增内部代际并清空条目，`record()` 只接受与当前代际一致、来自完整新鲜 live 读数的负向结果，并发 refresh/toggle/remove/重授权/名册变化后旧在飞探测迟到结束绝不回填；`validUntil = min(判定时刻+15min, 每个支撑读数 observedAt+15min, 未过期 resetAt-1ms)`，`reuse` 须同时匹配 `accountId + generation + rosterFingerprint + recordedAt <= now <= validUntil`，时钟回拨/超窗/读数缺失/跳过或不可用候选 fail-closed 不复用。`index.server.ts` 在 `pressure === "ok"` 的冷归位分支先算 `cachedCold`，正向冷切直接 fast-path；负向 keep 仅当 `!hasUnsampledStandbyCandidate(cached)` 且仍新鲜负缓存全部匹配时才直接返回并跳过 `COLD_PROBE_COOLDOWN_MS` 后的全量 live 采样（仍经 `emitElectionLog`，七出口计数不变）；仅完整 live 采样返回后以评估开始时捕获的 `coldCacheGeneration` 与 `rosterFingerprint` `record`。手动 `refresh/recheck`、`clearDecision`（换号/切号落定/手动切号/关闭开关）、`remove` 成功、`submit/complete authorization` 确认结果、周期 `syncAccounts` 检测到名册/授权元数据指纹变化、离开冷归位资格、`cooldown/current-state-unverified` 早退与正向冷切均显式 `clear()`。`pressure !== "ok"` 仅由当前必选额度读数派生为 `low`（最低余量 ≤10%，既有低压/软切路径）或 `exhausted`（确认归零/≤0 或确认额度错误，既有耗尽硬切/等待路径）：两条路径绕过冷分支且不查询负缓存，并在离开 `ok` 时清空它；原始配额读取 HTTP 429 属既有 `QuotaStore` 读失败/退避，不是 `pressure` 取值，也不会进入或绕过冷归位负缓存。超过 15min 自动失效照常实测；低/耗尽路径、预算、选号评分、`server/election-scoring.ts`、`server/quota-store.ts`、`server/transaction.ts`、`server/paseo-client.ts`、`scripts/**`、共享母版/向量、runtime 零改动。
  - **SDK `0.23.1` 对齐**：`package.json` `dependencies.@getpaseo/client` 与 `devDependencies.@getpaseo/plugin` 精确升至 `"0.23.1"`；`npm install` 仅更新 `package-lock.json` 中 `@getpaseo/{client,plugin,protocol,relay}` 四包到 `0.23.1`（version/resolved/integrity、root 声明、传递依赖与 peerDependencies 同步；生产依赖仍仅 `@getpaseo/client`+`ws`，`@getpaseo/plugin` 仍 dev）；`package.json.version` 与 lock version/root version 保持 `0.10.0`，`paseo-plugin.json requirements.paseo` 保持 `">=0.23.0"`。`tests/sdk-0224-alignment.test.ts` 标题/版本断言升级 `0.23.1` 并新增四包已安装精确版本与传递闭包校验；`tests/r228-0230-convergence.test.ts` sdk-mock 保真测试对齐已安装 `@getpaseo/protocol@0.23.1`（实测 `DirectoryFieldValueSchema` 定义仍逐字一致）。
  - **先红后绿回归与证据**：未改生产码的旧基线 `ba68baa5` + 基线依赖 `0.23.0` 上新增 `tests/r240-ag-wincred-cache.test.ts` 6 条、`tests/r240-ag-cold-negative-reuse.test.ts` 真实 `contribute`+`QuotaStore` 行为 1 条、`tests/r240-ag-cold-negative-cache.test.ts` 6 条，实测 `tests 13 / pass 0 / fail 13`；行为红：30s 重复拉起助手 2 次、并发 3 调用拉起 3 个助手、并发失败 2 次、写前旧读取污染新缓存、`invalidateCache` 后旧读取覆盖（最终用例另覆盖写入进行期间并发读取的二次代际轮换）、冷归位第二轮仍对 5 个备用账号各发 1 次 live 探测（`delta=[1,1,1,1,1]`、`live:5`、无 `fast-path`）；纯缓存模块缺失及接线断言红为预期 TDD 红。仓外证据 `artifacts/work-r240-ag/logs/red-baseline.log`。初轮修复后定向 33/33 绿（R1 收口后新增回归 7/7、相关 8 文件 40/40，见下条）；D-A2 真实行为同时验证 `600s` 复用零备用账号探测、`900_001ms` 超窗恢复 `live:5`、手动 refresh 后下一次冷归位仍 `live:5`、硬切耗尽路径照常全部 live 实测。最终同版全套门禁（Node `v24.24.0`，真实宿主 Paseo `0.23.1`）全部 exit 0：`npm run typecheck`；`CA_BROWSER_CHANNEL=msedge npm test` 核心单元 `tests 10331 / pass 10329 / fail 0 / cancelled 0 / skipped 2 / todo 0`（2 条既有平台条件跳过）、UI 结构 `19/19 pass`、真实无头 Edge 浏览器 `9/9 pass`；`npm run build:check`（`PASS host=0.23.1 installedSdk=0.23.1 ... clientBytes=133027 serverBytes=6515452 compileMs=2881`，UI contract 8 文件 clean）；`node scripts/check-host-compile.mjs --managed-install`（`managed-install: OK ["npm","ci","--omit=dev"]` 安装 11 包，`PASS host=0.23.1 installedSdk=manifest-build managed-install=manifest-build ... serverBytes=6515452 compileMs=8700`）；`check-docs` `PASS (pin=0.23.1 version=0.10.0)`；`check-requirements` `PASS (active=40 retired=0 bindings=417 hybrid=0 manual=0 uiReal=2)`；`check-log-sanitize` `PASS (files=51 sanitizers=6)`；`check-paseo-runtime-contracts` `PASS (files=52 violations=0 allowlisted=0)`。定向 R240 相关 7 文件 `33/33 pass`；证据仓外 `artifacts/work-r240-ag/logs/green-*.log`。
  - **跨机独立终审 R1 收口（普通追加提交于 `a80c4f4f935ef63b58e42c6bd480d8bd33cad79a` 之上，不 amend/rebase/强推；版本仍 `0.10.0`）**：
    - **必修 `R1-M1` 名册指纹 + 未缓存候选阻断**：`server/cold-reclaim-cache.ts` 新增 `coldReclaimRosterFingerprint(accounts)`（稳定排序 SHA-256；包含全部非 `quota` 自身元数据及未来 `updatedAt`/`authFingerprint` 类授权字段，忽略易变配额读数；输入顺序无关，新增/删除/重授权/状态或元数据变化必变）与 `hasUnsampledStandbyCandidate(samples)`（任一 skipped/不可用/缺配额/受限候选即禁止复用）。负缓存条目与 `reuse()` 同时校验 `accountId + 内部 generation + rosterFingerprint + 时间窗`，`record()` 绑定评估开始捕获的指纹与代际。`index.server.ts`：冷分支仅 `!hasUnsampledStandbyCandidate(cached)` 时查询负缓存；`remove` 在 `backend.removeAccount` 成功后显式 `clear()`；`submit-authorization`/`complete-authorization` 在确认 `backend` 结果后、失效该账号缓存前显式 `clear()`；周期 `syncAccounts` 后计算名册指纹，与 `lastAccountRosterFingerprint` 非空旧值不同即显式 `clear()` 并更新观测。新增高配额备用号进入时旧实现因 `skipped/no-quota` 仍 `fast-path` 零探测，新实现强制 live 探测全部候选并真实冷归位落定至新号；remove 删除备用号、重授权（即使名册元数据不变且配额快照仍新鲜）后下一轮均重新 live 采样。
    - **建议 `R1-S1` 统一失效代际防在飞回填**：`ColdReclaimNegativeCache` 内部单调持有只读 `generation`，唯一失效入口 `clear()`（含非负向/不可用 `record()`）递增代际并清空条目；`record()` 只接受 `input.generation === cache.generation` 的当前结果并静默拒绝旧代际在途结果，`reuse()` 校验当前代际与条目代际。并发 refresh/开关切换/remove/重授权/名册变化调用 `clear()` 后，旧 live 探测迟到结束绝不回填，新代际探测可正常回填；`index.server.ts` 评估开始捕获 `coldCacheGeneration` 用于 `reuse/record`，外部 `coldIdleGeneration` 继续只服务既有提交守卫。
    - **建议 `R1-S2` 真实 tick 超时测试纠偏**：`tests/r240-ag-wincred-cache.test.ts` 最后一条改为实际 `await` 由真实挂起 `WinCredService` runner 驱动的生产 `createTickReadEmailReader`（删除立即成功的假 reader），验证真实约 3s 等待上界后保留旧邮箱、仅记 1 条 `tick readEmail failed` 且含 `stage=timeout action=read timeout=3000ms`、不污染正向/失败缓存（直接读取仍为真实等待超时且 `fromFailureCache:false`）、底层 runner 仅拉起 1 次、助手最终完成时 `force:true`/下一 tick 复用同一在飞结果或正向缓存（runner 恒为 1）、下一 tick 输出恰好 1 条恢复 info。该纠偏测试在未改生产码的 `a80c4f4f` 上即绿（D-A1 生产实现无缺陷）。
    - **建议 `R1-S3` 文档与注释精确化**：`OVERVIEW.md`/`REQUIREMENTS.md` 本文件精确区分 `pressure !== "ok"` 与原始配额读取 HTTP 429——前者仅由当前必选额度读数派生为 `low`（最低余量 ≤10%，既有低压/软切路径）或 `exhausted`（确认归零/≤0 或确认额度错误，既有耗尽硬切/等待路径），两者绕过冷归位分支、从不查询负缓存并在离开 `ok` 时清空；后者属既有 `QuotaStore` 读失败/退避，不是 `pressure` 取值，不会进入或绕过冷归位负缓存。`index.server.ts` 与 `server/cold-reclaim-cache.ts` 注释同步同一口径。
    - **R1 先红后绿与证据**：在未改生产码的 `a80c4f4f` 上运行纠偏后的 `tests/r240-ag-wincred-cache.test.ts`（6/6 绿，含 R1-S2）与新增 `tests/r240-r1-cold-regressions.test.ts`（7 条全红：旧负缓存对新增高配额号 `skipped:1` 仍 `fast-path` 零探测、remove 后 `fast-path` 且剩余候选 `delta=[0,0]`、重授权后 `fast-path` 且候选 `delta=[0,0,0]`；纯缓存缺 `coldReclaimRosterFingerprint`/内部 `generation`；接线缺失），合计 `tests 13 / pass 6 / fail 7`，仓外 `artifacts/work-r240-ag/logs/red-r2-baseline.log`。实现后定向相关 8 文件 `40/40 pass`（`logs/green-r2-targeted.log`），完整 `npm test` 核心单元 `tests 10331 / pass 10329 / fail 0 / cancelled 0 / skipped 2 / todo 0`、UI 结构 `19/19`、真实无头 Edge 浏览器 `9/9`；typecheck/build:check（`host=0.23.1 installedSdk=0.23.1 ... serverBytes=6515452 compileMs=2881`）/managed-install（真实 `0.23.1` 宿主，`installedSdk=manifest-build ... serverBytes=6515452 compileMs=8700`）/check-docs/check-requirements（`bindings=417`）/check-log-sanitize/check-paseo-runtime-contracts 全部 exit 0，证据仓外 `logs/green-r2-*.log`。
  - **文档**：`OVERVIEW.md` 现时态 SDK/宿主叙述更新为 `0.23.1`/`>=0.23.0` 并追加 R240 段；`REQUIREMENTS.md` 顶部/需求变更记录登记 R240、新增 REQ-40 并同步 REQ-11/REQ-13/REQ-17/REQ-39 的 120s TTL 契约与 `0.23.1` 绑定；本文件顶部严格独立行 `## Unreleased`，既有已发布 v0.10.0 及更早版本节保持不变。

## v0.10.0（2026-12-30）

- **R228（Wave 2B）`antigravity-accounts` 纯 Paseo `0.23.0` 收敛（分支 `feat/r228-0230-simplify`，基于 `origin/main` `v0.9.2` / `3d53389353bc2b0e2cf7bc8b3754ef1614713d31`，版本保持 `0.9.2`，目标版本 `v0.10.0` 仅规划不发版，不推 `main`/`dev`、不打 tag）**：
  - **`S-B6` 显式 RPC 权限**：对照本机真实 `@getpaseo/plugin@0.23.0` 的 `PluginRpcContract` / `PluginSubscriptionContract`（`permissions?: PluginRpcPermissions`，SDK 默认内部回退 `["daemon.manage"]`），`shared/contracts.ts` 为全部 4 个管理契约显式声明 `permissions: ["daemon.manage"]`——`accounts.snapshot`、`accounts.resume-quota`、`accounts.control` 三条 RPC 与 `accounts.status` 订阅；声明与旧隐式默认完全一致，不放宽权限边界，也不把调用者作用域 `context.paseo` 引入后台任务。
  - **清理 `0.22.4` 回退并 fail-closed**：`server/paseo-client.ts` 新增 `requireServicePaseo(server)` / `SERVICE_PASEO_REQUIRED_MESSAGE`，`index.server.ts` `contribute(server)` 在最外层（任何 handler、hook、timer、后台 job、桥接文件暂存之前）校验真实 `server.paseo` 的 `agents.list`/`agents.ref`/`config.get`/`config.patch`，缺失、`null` 或空壳句柄立即抛错；`PaseoLocalClient` 的 `listAntigravitySessions`/`reloadAgent`/`patchConfigProviders`/`getDaemonConfig` 统一经 `#requireServiceApi` 要求可用服务句柄，彻底删除 0.22.4 无 `server.paseo` 时回退自有长连接的分支（不再调用 `fetchAgents`/`refreshAgent`/`patchDaemonConfig`/`getDaemonConfig`）。`reloadAgent` 先校验句柄再暂存桥接文件。`dataDir` 存储路径不变；未重写或退役 `server/paseo-client.ts`（`S-B7.2` 暂缓）。
  - **时间线只走 `pages()`，移除单页回退**：`fetchTailTimeline` 在宿主场景只走 `server.paseo.agents.ref(id).timeline.pages({ direction:"tail", limit:200, wholeTurns:true, timeoutMs, signal })`；服务句柄存在但缺 `timeline.pages` 时直接 fail-closed，不再吞错回退自有连接。经核实 `@getpaseo/client@0.23.0` `DaemonHostClient.fetchAgentTimelinePages(agentId, options)` 真实存在且为有界分页迭代器（`dist/daemon-client-core.d.ts:1415`、`timeline-paging/index.js`），因此独立外部连接保留该分页适配；若客户端连 `fetchAgentTimelinePages` 都没有则抛错 fail-closed。删除 0.22.4 专用 `#readLegacyTailTimeline`（单次 `fetchAgentTimeline`）、`TIMELINE_LEGACY_TAIL_LIMIT` 与 `stopReason:"legacy"`。R220 全部预算/截断语义原样保留：`maxEntries`(2000)/`maxBytes`(4 MiB)/`timeoutMs`(10000)/`signal` 硬上限、首/续页裁剪或拒绝、`complete`/`truncated`/`stopReason`/`pages`、超时不等待不守规矩迭代器的 `return`；`index.server.ts` 4 处 + `server/transaction.ts` 13 处（共 17 个实际调用点，派单口径 14 处）全部继续经唯一 `fetchTailTimeline` 消费并在 `truncated` 时 fail-closed，不误判 `completedNormally`、不伪造 `user_message` 去重边界、不重复投递、不阻塞切号关键路径。
  - **SDK / 清单 / 白名单对齐**：`package.json` 中 `@getpaseo/client`（dependencies）与 `@getpaseo/plugin`（devDependencies）精确升至 `0.23.0`，`npm install` 仅将 `@getpaseo/{client,plugin,protocol,relay}` 四包同步到 `0.23.0`（`package-lock.json` version/resolved/integrity 同步；生产依赖仍仅 `@getpaseo/client` + `ws`）；`paseo-plugin.json` `requirements.paseo` 抬升为 `">=0.23.0"`；`package.json.version` 保持 `"0.9.2"`，`paseo-plugin.json` 描述仍为 `v0.9.2`。`scripts/**` 唯一白名单改动是 `scripts/ui-structure/sdk-mock.ts` 增加根入口 0.23.0 新增的 `DirectoryFieldValueSchema` 运行时导出，定义逐字复制自已安装 `node_modules/@getpaseo/protocol/dist/provider-config.js:46-49`（`managed` / `custom` 带 `path.trim().min(1)`），其余 `scripts/**`、共享脱敏母版与嵌入 runtime 零改动。
  - **先红后绿与测试**：新增 `tests/r228-0230-convergence.test.ts`（13 例：4 条显式权限、5 条无/残缺 `server.paseo` 的后台方法 fail-closed、2 条时间线缺分页能力/残缺句柄 fail-closed、1 条外部连接 `fetchAgentTimelinePages()` 正例、1 条 `sdk-mock` 与真实 protocol 行为及逐字定义保真）并同步既有 `tests/r220-ag-service-api-lifecycle.test.ts`（两条 0.22.4 回退用例改为 `contribute` 缺失/`null`/空壳 `server.paseo` fail-closed）、`tests/r220-ag-bounded-timeline-window.test.ts`（原 0.22.4 回退用例改为无分页能力 fail-closed）、`tests/paseo-client.test.ts`（原裸客户端自有连接列会话用例改为 fail-closed）、`tests/sdk-0224-alignment.test.ts`（升级为 0.23.0 钉死/清单/现时态文档回归）、`tests/fix242-r136-audit-fixes.test.ts`（宿主底线断言同步 `>=0.23.0`）与 `tests/r150-auto-continue-invalid-arg-400.test.ts`（版本史顶部标题按 R228 要求接受严格 `## Unreleased` 并保留 released 标题严验）。在未改生产码的 `3d533893` 基线上（旧 SDK `0.22.4`）实测：新文件 `tests 13 / pass 1 / fail 12`（唯一绿为外部连接既有分页正例；其余 12 条为行为性红：权限未声明、缺失/残缺句柄仍回退自有连接、单页 `fetchAgentTimeline` 仍被当完整窗口、`sdk-mock` 缺导出），更新后的既有测试 `tests 35 / pass 29 / fail 6`（R228 新增/改写的 6 条全部行为性红），证据落盘仓外 `logs/red-r228-convergence.log` 与 `logs/red-r228-updated-existing.log`；实现后全绿证据见仓外 `logs/green-*.log`。
  - **绿色门禁实测（2026-12-30，Node `v24.24.0`，最终代码内容；证据仓外 `logs/green-*.log`）**：`npm run typecheck` exit 0；`npm run build:check` exit 0（`[check-host-compile] PASS host=0.23.0 installedSdk=0.23.0 id=antigravity-accounts clientBytes=133027 serverBytes=6506493`，UI 契约 8 个客户端可达源文件 U1/U3/U4/U5a clean）；`node scripts/check-host-compile.mjs --managed-install` exit 0（隔离副本真实 `npm ci --omit=dev` 安装 11 包，`managed-install: OK ["npm","ci","--omit=dev"]`，`PASS host=0.23.0 installedSdk=manifest-build managed-install=manifest-build id=antigravity-accounts clientBytes=133027 serverBytes=6506493`）；`node scripts/check-docs.mjs` exit 0（`PASS antigravity-accounts (pin=0.23.0 version=0.9.2 history=CHANGELOG.md)`）；`node scripts/check-requirements.mjs` exit 0（`active=39 retired=0 bindings=388 hybrid=0 manual=0 uiReal=2`）；`node scripts/check-log-sanitize.mjs` exit 0（`files=50 sanitizers=6`）；`npm test` exit 0：核心单元 `tests 10311 / pass 10309 / fail 0 / cancelled 0 / skipped 2 / todo 0`（2 条既有平台条件跳过），`test:ui-structure` 真实宿主替身结构测试 `19/19 pass`，`verify:ui` 真实无头 Edge 浏览器端到端 `9/9 pass`；定向 R228 相关 8 文件 `73/73 pass`（`logs/green-r228-targeted.log`）。工作树仅包含本次允许改动，`scripts/**` 仅 `scripts/ui-structure/sdk-mock.ts`（9 行插入，无其他改动），`runtime/`、共享脱敏母版与嵌入资产零改动。
  - **文档**：`OVERVIEW.md` 现时态宿主底线与 SDK 叙述同步 `0.23.0` / `>=0.23.0` 并追加 R228 纯 0.23.0 收敛段；`REQUIREMENTS.md` 新增 REQ-39、同步 REQ-38 的 0.23.0-only 验收与绑定（移除 0.22.4 回退绑定）、更新顶部 `最后更新`；`CHANGELOG.md` 顶部为严格 `## Unreleased`。未发布条目只落本文件，`OVERVIEW.md` 不保留任何 `Unreleased` 标题。

### v0.9.2（2026-12-29）

- **R220（Wave 2A）`antigravity-accounts` 0.23.0 手动切号后台服务句柄收口与有界时间线窗口适配（分支 `feat/r220-0230-service-api-and-pages`，基于 `origin/main` `v0.9.1` / `4f3791be98cebaa05eecbc74f3c60a148b77c8c3`，版本保持 `0.9.1`，仅开发/测试/推送分支，不发版）**：
  - **`D-B1`/`S-B1` 长命服务句柄单一所有者**：`index.server.ts` `contribute(server)` 最外层解析 `const servicePaseo = (server as { paseo?: PaseoApi }).paseo;` 并注入 `new PaseoLocalClient({ serviceApi: servicePaseo })`；0.23.0+ 的会话列表/重载/配置读写/时间线分页优先走长命 `server.paseo`，0.22.x 无该属性时由既有长命 `paseoClient` 自有连接承担。`TransactionDeps`（`listSessions`/`reloadAgent`）、`SwitchRequest`、`startSwitch`/`retryRecovery`/`skipUnverifiedRecovery` 及 `#runSwitch`/`#recoverPostWriteReload`/`#reloadAndVerify`/`#pruneInactiveTxIds`/`#escalateTargetFailureFromRecovery`/`#commitRecoveryReloadEntry` 等私有方法彻底移除 handler 透传 `api?: HostApi`，`context.paseo` 不再进入任何后台 job 或模块字段；`paseoClient` 的 `listAntigravitySessions()`/`reloadAgent()`/`patchConfigProviders()` 改为仅使用长命所有者，新增 `getDaemonConfig()`，`cleanupLegacyOverrides(client, { now?, platform? })` 同步移除 `api` 选项。`dataDir` 仍由 `paseoClient.dataDir`（`<PASEO_HOME>/plugin-data/antigravity-accounts`）决定，存储路径零变更；`server.paseo` 在 0.23.0 由宿主提供，不猜测 `server.host` 语义。
  - **`D-B2`/`S-B2` 版本感知整轮/证据窗口读取器**：`server/paseo-client.ts` `fetchTailTimeline(agentId, optionsOrLimit?)` 在 0.23.0 下优先经 `server.paseo.agents.ref(id).timeline.pages({ direction:"tail", limit:200, wholeTurns:true, timeoutMs, signal })`，或经自有 SDK 连接 `fetchAgentTimelinePages(agentId, options)` 迭代分页，按 `startCursor` 向 `before` 续页直到覆盖目标回合起点/命中证据/`hasOlder === false`，合并去重并按 `seqEnd` 时序排序；支持 `targetTurnId`、`throughSeqEnd`、`evidence` 与显式保护上限 `maxEntries`（默认 2000）、`maxBytes`（默认 4 MiB UTF-8 JSON 字节）、`timeoutMs`（默认 10 000 ms）、外部 `signal`。结果始终带 `complete`/`truncated`/`stopReason`/`pages`，首/续页超预算时返回 `complete:false, truncated:true`（`max-entries`/`max-bytes`/`timeout`/`aborted`/`page-error`）且硬上限不超、超时不挂死；0.22.4 不支持分页时平滑回退原单次 `fetchAgentTimeline(agentId,{ direction:"tail", limit:24, wholeTurns:true })` 并保留显式本地类型兼容当前 0.22.4 TypeScript 编译。新增 `isTimelineTruncated` 与 `TIMELINE_*` 常量；旧测试替身缺省标记视为完整。
  - **17 处消费点与 `truncated` fail-closed**：`index.server.ts` onQuotaStop、turn.after 两分支与 `resumeQuotaTurns` backfill（truncated 跳过不写猜测边界）；`server/transaction.ts` `#recordBlockedPrompt`（truncated 无法定位原始未消费 `user_message` 时返回 false 保留 spool 不 ack，不伪造 `timelineSeqEnd=0`、不丢 `originalMessageId` 去重边界）、`reconcileQuotaNotices`（truncated 无快照不误当归档删除）、`pruneStaleResumes`（truncated 缺证据保留 needs-user-check）、`#interruptBusySessions`（单页最新快照 max seqEnd，不阻塞中断关键路径）、`#confirmInterruptedResumes`/`#classifyUnconfirmedSwitchResumes`（仅在真实 `turn_completed` 证据下判 `completedNormally`；truncated 缺证据保持未确认，既不丢弃也不误确认/续跑，切号仍落定 `ready`）、`#processOneResume` dispatched/pre-dispatch/latestTail（truncated 缺证据保留 dispatched/pending，不误标 sent、不误删、不发送）、`#processGateBlockedResume`（truncated 缺重投递证据保留 pending 不发送，latestTail 复核 truncated 回退 `prepared→pending`）；`snapshot:<timestamp>` 合成回合保持旧整轮尾窗语义。onQuotaStop/turn.after 继续以最新页最大 `seqEnd`/agent 快照登记 quota-stop。
  - **先红后绿与回归**：未改生产码 `4f3791be` 基线上新增 `tests/r220-ag-service-api-lifecycle.test.ts`（0.23.0 `context.paseo` RPC 返回即销毁，手动 switch/retry 经 `server.paseo` 完整到 `ready`；0.22.4 无 `server.paseo` 经 `paseoClient` 自有长连接完整到 `ready`；0.23.0 quota-stop hook 在 >250 行且 >600 KiB 回合上经长命服务句柄续页并登记最大 `seqEnd`）与 `tests/r220-ag-bounded-timeline-window.test.ts`（>250 行且 >600 KiB / 少行 >600 KiB 分页、0.22.4 回退、`maxEntries`/`maxBytes`/`timeoutMs`/`signal` 预算、原始 `user_message` 定位与去重边界、gate-blocked 已重投递不重复发送、`completedNormally` 丢弃、以及 truncated fail-closed 保留 spool/pending/未确认），配套 `tests/r220-timeline-host.ts` 忠实模拟 0.23.0 200 行 / 512 KiB 有界页；红基线 `logs/red-unit.log` 为 `tests 16 / pass 0 / fail 16`（全部行为性断言失败，旧代码必红）；实现后定向 `16/16` 绿（`logs/r220-targeted-2.log`）、完整 `npm test` 绿基线（`logs/green-unit.log`）。同步既有 `tests/paseo-client.test.ts`/`tests/legacy-config.test.ts` 构造方式为 `serviceApi` 与 `tests/fix229-engine-harness.ts` 的 `depsOverrides`。`package.json`/`package-lock.json`/`@getpaseo/*`/`paseo-plugin.json`/`scripts/**`/共享模板零改动，仅推送 `origin/feat/r220-0230-service-api-and-pages`。

### v0.9.1（2026-12-29）

- **R132 共享脱敏母版 a9fc4d76 同步与 AG 嵌入 runtime 重建（个人隔离空间，仓外独立 worktree `artifacts/work-r132-master-sync/antigravity-accounts`，分支 `chore/r132-master-sync-a9fc4d76` 基于 `origin/main` `81b128f0df43a47fd1c5cb3aa9a425481707f723`，版本保持 `0.9.0`，不升版本号、不发版，仅推功能分支）**：经母仓 `node scripts/sync-gates.mjs --apply --repos antigravity-accounts` 精准同步本仓对应 10 个模板副本（哈希口径统一为 LF 规范 Git blob SHA-256，旧侧按基线 `HEAD` tracked blob 复算）：`shared/private-text-redaction.ts` 287,019 B / `b3781963ebe1a7f1499e0ac3f20822ee302c7f64422faff2eb8635321c5b7646` → 300,767 B / `a9fc4d76ec8c6a8d0a1c81df5b0ec013699f26c8ef592fbf18f6aaaddda42379`（R142 v11 跨行裸 authority/@ 结构化脱敏；导出名集合仍 19 个）；`tests/fixtures/path-redaction-vectors.json` 保持 619,511 B / `32d41b4f0b0aaafaa7ffbdff4da8b608f526ac70a7a36cb358a4187ab6884264`（1,892 条），`scripts/release.mjs`（23,292 B / `039d998e3918301e395c1660776ef9efe9f75b5648df0f81342764173b38c87e`）、`scripts/release-selftest.mjs`（43,247 B / `7fa0a3807f2b742416d2c3de4bfd6e40562471b4d1487506922593d42dd309f6`）、`server/local-daemon-connection.ts` 与五个门禁脚本的 tracked 内容原已与现行模板一致，Git canonical 无 diff（apply 仅统一工作树 LF 为模板原始字节）。按本仓契约执行 `node scripts/embed-runtime.mjs` 由新母版重建嵌入 runtime：`runtime/private-text-redaction.mjs` 为 300,869 B / `83fbc88db1ee8b6ea6a7e787e0d35e4935e2a3d2ffca44bcd266f462ab01ee78`，`server/runtime-assets.generated.ts` 为 438,845 B / `0f2c535ca03d62296390319fd899b84184b89bf21ff52132cfb7fea3f440cd4c`（`runtime/agy-bridge.mjs` 等其余资产不变），`node scripts/embed-runtime.mjs --check` 退出 0。新母版导出名/签名对 `server/error-log.ts`、`server/notifications.ts`、`server/runtime-paths.ts` 与生成 runtime 的全部调用点成立，手写业务源码零适配；仅将既有测试 `tests/fix218a-ag-email-redaction.test.ts` 中误写旧计数的标题 `229-1 master sync: AG repo fixtures carry all 560 vectors (217-M/220-M/224-M/228-M/229-1 groups)` 按同一用例实际断言与新母版现行 1,892 条向量更新为 `229-1/R141 r15 master sync: AG repo fixtures carry all 1892 vectors (217-M/220-M/224-M/228-M/229-1/R141 r15 groups)`（该用例本就断言 1,892 条与唯一 ID，未改任何断言；另一条 `220-M regressions under the 560-vector 229-1 master` 的 560 是 229-1 历史阶段名称，保留）并同步 `REQUIREMENTS.md` 中该绑定标题全部出现处。运行时脱敏行为随母版收紧，需随下一次正式发版生效；`sync-gates --check` PASS，官方门禁与 release 目标树模拟结果见仓外报告 `artifacts/work-r132-master-sync/REPORT.md`。

### v0.9.0（2026-12-28）

#### R198 · antigravity-accounts v5 通用无分档公式改造（分支 `feat/r198-ag-formula-v5`，已合入 `origin/main` v0.8.9（`3f510ead8ca5679408178069e614002c501f8eca`，保留 v0.8.9 全部功能/测试），版本升至 `0.9.0`）

- **职责拆分**：新增纯计算模块 `server/election-scoring.ts`（唯一公式 `Score(i)=max(0,1-c/R_eff)*(1/(T_eff+T0))*(1+β·u)`，`c=0.10`、`T0=5h`、`β=0.5`；`k_g` 量纲统一、木桶合成、第一/第二/第三池与避让/稳定主机槽位哈希排序）、`server/election-calibration.ts`（`KCalibrator` 抗噪自校准量纲比：默认 14、钳位 [4,25]、同一连续清洁段内自段起点基线累计达 Δs≥0.15 且 Δw≥0.005 时采样一次 Δs/Δw 并以当前读数为新基线，回升/双窗重置变化 >60s/不清洁/乱序断段换基线，最近 5 条滚动中位数）、`server/election-state.ts`（滚动 15 分钟外部烧号 `Δs≥5%` 追踪、非额度故障 `5m→15m→45m` 退避、60 分钟冷归位计时谓词与提交前复核守卫 `canCommitColdReclaim`、稳定主机标识）、`server/election-audit.ts`（`account#<10 hex>` 短哈希假名脱敏决策审计行及 `electionAuditTriggerSource` 映射）、`server/election-target-verify.ts`（切前单目标活体核验：新鲜读数回灌重排、读取失败记非额度退避、跌至 0 分/不再优于次优/冷归位跌破 1.5x 自动改选或放弃，最多 3 次有界重验）。`server/election.ts` 收敛为压力/冷却判定与决策组装，`previewStandbyCandidate`、`idle-soft`、`hard`、`cold-idle-reclaim` 四处共用 `scoreAndRankAccounts`；零固定天数分档、无旧 48h 临期/旧三梯队/旧 `weekly<=1%` 软切/旧裸百分比比较。
- **铁律 1（何时切号）**：硬耗尽（`-32042`/任一必选窗口 0%）强切；空闲收尾 `idle-soft` 统一按 `R_cur<=0.05`（`R=min_g min(s,k_g·w)`，不再以 `weekly<=1%` 提前浪费约 14% 管热缓存）；新增可一键开关的 `cold-idle-reclaim`（默认开启，`StateStore` 持久化 `coldIdleReclaimEnabled`；仅真实 AG 回合结束与用户手动切号更新 `lastRealAgTurnEndAt`/`lastManualSwitchAt`，后台额度轮询绝不重置；需连续空闲 ≥60 分钟、无运行中回合、目标 `Score>=1.5×Score(cur)`，且绝不开封未开封 100% 新号或抢占已有余量号）。冷归位与空闲预切仍 100% 保持事务前空闲核验、失败/取消不回滚。
- **铁律 2（选哪个号）**：硬排除受限/未授权/非 Pro（保持 `preferProOnly`）；非额度连续故障指数退避持久化于 `failureBackoff`，退避期内跳过候选，首次健康完成回合或用户手动切入成功后清零，并使第三池残血兜底失效；第一池按物理评分降序，与最高分差距 `<15%` 的近档优先避开近 15 分钟被外部（非本机活跃号）`Δs≥5%` 消耗的号，均静止/全燃烧时按 `sha256(稳定主机标识 + accountId)` 错峰；第二池（`w>=1 && weeklyResetAt==null`）仅第一池为空时由硬切/空闲收尾启用，冷归位不启用；第三池仅硬切及对应预览且前两池均空、无非额度失败排除时启用，门槛统一 `R_i>=0.01`（每组双窗仍 >0）按 `R_i` 降序，人话原因如「更早周重置 · 满血 5h 长跑」「可无缝跨过 5h 刷新」「同紧迫档 · 周清理压力更高」「已跳过不足缓存回本线的残血号」「未开封满血保鲜启用」。
- **铁律 3（单一真相/审计/界面/文档）**：`server/quota-store.ts` 新增 `onFreshQuota` 观测钩子接入 `KCalibrator` 与 `ExternalBurnTracker`；`index.server.ts` 在每次实际硬切/空闲软切/冷归位/耗尽等待落一行 `[antigravity-accounts] decision-audit {...}` 结构化脱敏审计（无邮箱/token/凭据），切前双阶段核验接入 `verifyAndReselectSwitchTarget`；`shared/contracts.ts` 新增 `snapshot.coldIdleReclaimEnabled` 与 `control.action="set-cold-idle-reclaim"`；`client/accounts-screen.tsx` 在自动切号面板提供「冷缓存空闲归位」清晰两态开关与确认弹窗新文案。`REQUIREMENTS.md` 登记 REQ-37 与测试绑定，`OVERVIEW.md` 现时态选号叙事同步 v5。
- **先红后绿/测试**：新增 `tests/r198-ag-formula-v5.test.ts` 13 条（红基线：未改生产代码时 `ERR_MODULE_NOT_FOUND server/election-scoring.ts`，`tests 1 / pass 0 / fail 1`；修复后 13/13 绿），含 104,832 组合全网格穷举（另有 26,856 次单调比较、9,120+ 冷归位正反向配对及避让/哈希组合）不变量、k 双重置/滚动中位数抗离群、多组木桶、`R_cur<=0.05` 与 60 分钟冷归位/手动切号保护/后台轮询不重置/开关、15 分钟外部 `Δs≥5%` 避让、切前活体跌落重排有界、5m/15m/45m 退避、四处入口单一真相与零敏感审计；既有 `tests/election.test.ts` 保留 47 条测试数量并逐条按 v5 更新旧规则断言（旧 48h/三梯队/weekly≤1%/2% 容差/裸百分比等冲突项），`election-log-dedup` 调用点计数 5/7→7/9 与 `election-observability` 原因码更新；新增 UI 结构测试（`tests/ui-structure/antigravity-accounts.structure.test.tsx`）与真实无头浏览器点击测试（`tests/browser/ui.test.mjs`）覆盖冷归位开关两态文案与 `set-cold-idle-reclaim` 派发。
- **终审 r1 集中修复（必修 5 + 建议 5，版本保持 `0.9.0`）**：① `KCalibrator` 修正同一连续清洁段内遇读数回升、双窗重置变化 >60s、不清洁或乱序立即断段重设基线，同步删去文档“相邻”措辞；② `ExternalBurnTracker` 改为按 `(accountId, groupId)` 维护滚动 15 分钟观测序列，先淘汰 ≥15m 旧样本再与剩余最大值比较、重置变化清空、静止重读不续期；③ `hasNonQuotaFailureExclusion` 与 `SwitchEngine` 区分防回切排除（`origin-prior-account`）与非额度失败排除，且 `failureBackoff` 仅统计本次候选集中未过期退避、删号同步清理 `failureBackoff[id]`；④ 抽出纯守卫 `canCommitColdReclaim` 并引入 `coldIdleGeneration`（`markRealTurnEnded`/`markManualSwitch`/`set-cold-idle-reclaim` 同步递增），在途冷归位提交前用最新时刻/锚点/代际/开关双复核（纯守卫 + 源码接线锁定，未做宿主时序 E2E）；⑤ `pluginStateSchema` 两时间戳改 `.positive()` 且谓词把 ≤0/NaN 视为缺失；⑥ `election-audit` 双层强制 `account#<10 hex>` 短哈希假名；⑦ `verifyAndReselectSwitchTarget` 对活体读取失败回调 `recordAccountFailure`，额度漂移不记退避；⑧ `electionAuditTriggerSource` 统一映射触发源且 switch 持久化审计仅最终提交成功后记一次。新增 8 个 `tests/r198-r1-*.test.ts` 与 2 条 `tests/transaction.test.ts` 集成回归全部先红后绿。
- **复审 r2 完整规格重写与 2 项建议收口（必修 2 + 建议 2，版本保持 `0.9.0`）**：① 按完整规格重写 `server/election-calibration.ts` `KCalibrator` 断段状态机——每个 `(accountId, tier, groupId)` 保存 `segmentStart` 与 `lastObserved` 双状态，快照未出现的旧组/旧 tier 立即清理，不清洁/越界与 `r.at≤lastObserved.at` 乱序/重复时间戳均保守删除 key 且不作基线，重置跳变 >60s 或相对 `lastObserved` 的 s/w 任一回升重设段起点，达阈值采样入 5 条滚动中位数 `[4,25]` 并推进 `segmentStart`；新增独立参考实现与 25,000 条随机序列逐步差分回归 `tests/r198-r2-calibration-diff.test.ts`（0 不一致）；② `server/election-state.ts` `ExternalBurnTracker` 在本机活跃期间清空旧滚动样本与旧 burn 标记且不写入本地消耗样本，杜绝切走后借本地峰值误报外部烧号；③ `index.server.ts` `electFallbackTarget` 不再于预选阶段写 switch `target-fallback` 审计，改为通过可用性检查后暂存并于最终提交 `ready` 成功后记一次。

### v0.8.9（2026-12-27）

#### 派单 242-R141 / R141：r15 共享脱敏母版、统一向量与发布门禁同步（分支 `chore/r141-sync-gates`，基于 `main` `19f07569`，2026-12-27，不升版本号、不发版）

- **权威母版与统一向量**：经母仓 `node scripts/sync-gates.mjs --apply --repos antigravity-accounts` 精准同步，`shared/private-text-redaction.ts` 对齐 R141 r15 晋升母版（`8f8986c1`，LF 287,019 B，SHA-256 `b3781963ebe1a7f1499e0ac3f20822ee302c7f64422faff2eb8635321c5b7646`），修复 URL 密码脱敏泄漏等，隐私默认零放宽；`tests/fixtures/path-redaction-vectors.json` 对齐 1,892 条统一向量（LF 619,511 B，SHA-256 `32d41b4f0b0aaafaa7ffbdff4da8b608f526ac70a7a36cb358a4187ab6884264`）。
- **发布门禁模板**：`scripts/release.mjs`（22,541 B，SHA-256 `e9030585addf208c9697b5cc21351a64438b8be6285352a2e2c8894af4ad9ccb`）与 `scripts/release-selftest.mjs`（35,833 B，SHA-256 `23353302b15008be1c13ee1ec34a5a3ebb95c3febaa7385b337a4be484e162d6`）同步到 `8f8986c1` 模板（发布脚本补齐目标版本树检查等发布前校验）。
- **桥接折行固定点与嵌入 runtime 重建**：R141 r15 新向量暴露 `runtime/agy-bridge.mjs` 在脱敏后折叠换行/空白时可能形成首遍未见的新 `"@host"` 提及，导致 `redactDiagnostic`/`sanitizeLogText` 二次调用继续变化；两漏斗改为先按母版脱敏并折叠为单行，再对折叠结果走同一幂等共享漏斗一遍，恢复显示/日志幂等并采用更严格的 fail-closed 遮蔽（既有单行日志/正常输出不变，受影响仅为空白折行新形成的提及；新增测试逐条固定更强输出）。`npm run generate:runtime`（`node scripts/embed-runtime.mjs`）重建 `runtime/private-text-redaction.mjs`（287,121 B，SHA-256 `e99081f118c6316d316f351a9dd08ff3fc816ffcea36e7c1dbaa70893d9da6b0`）、`runtime/agy-bridge.mjs`（84,979 B，SHA-256 `ca33bada6ea64f52529233381596df8d540823c39233630b679df9d4a678595b`）与 `server/runtime-assets.generated.ts`（424,838 B，SHA-256 `184c0a307935839c14dd3f3ebb1916e016faee01a005bd868fd9f87abbb13e4d`）；`node scripts/embed-runtime.mjs --check` 退出 0。运行时代码随母版及桥接折行固定点处理改变，需随下一次正式发版生效。

### v0.8.8（2026-12-26）

#### 派单 242-AG-r150 / R150：生成错误自动续跑支持 `INVALID_ARGUMENT (code 400)`（独立分支 `feat/r150-auto-continue-invalid-arg-400`，版本保持 `0.8.7`，预发布 `v0.8.8`）

- **根因与范围**：真实使用中 `agy` 偶发把 `⚠️ INVALID_ARGUMENT (code 400): Request contains an invalid argument.` 当作普通助手文本（`agent_message_chunk`）输出并以 `stopReason: "end_turn"` 正常结束回合；既有 `runtime/agy-bridge.mjs` 的生成错误自动续跑 `isGenRetryExhausted` 只识别两行 `agent executor error: generating and executing: ...` + `Output retries exhausted after N attempts.`，导致该错误被 Paseo 误判为正常完成。本单只扩展尾文本判定并沿用既有 `autoContinue` 状态机，不改版本号、不触碰受保护文件、不发版/不安装重载线上插件/不重启 Paseo。
- **统一尾文本判定（`runtime/agy-bridge.mjs`）**：新增 `classifyAutoContinueError(text)` 返回固定类别标识（`gen-retry-exhausted` / `invalid-argument-400`）或 `null`，`isGenRetryExhausted(text)` 保留为布尔兼容包装，`GEN_RETRY_LINE1`/`GEN_RETRY_LINE2` 两行匹配语义逐字保留。新增单行 `^(?:\u26a0\uFE0F?\s*)?INVALID_ARGUMENT\s*\(code\s+400\)\s*:\s*Request contains an invalid argument\.?$`（大小写不敏感、允许可选 `⚠`/`⚠️` 与空白）与折行形态（倒数第二非空行 `^(?:\u26a0\uFE0F?\s*)?INVALID_ARGUMENT\s*\(code\s+400\)\s*:?$` + 末非空行 `^Request contains an invalid argument\.?$`）。护栏：错误块必须位于未闭合代码块围栏外且处于文本最末尾；新增形态还要求错误块起始行之前为文本开头或空行——正常回复后空行紧跟 `⚠️ INVALID_ARGUMENT...` 准确命中，而围栏/`> ` 引用、正文中部讨论、后接任何非空文本、与前文同段无空行粘连的普通散文、同段行内引用与其他 400 文案一律不触发。额度错误/软额度通知、鉴权错误、用户 cancel 与 closing 优先级不变且始终高于续跑；同一账号不切号，沿用 `3s → 8s → 15s` 退避、默认单回合上限 `maxPerTurn=3`、10 分钟滑动窗口默认 `breakerMax=6`、闸门关闭停靠 `docked` 与 `abortContinuation` 中断结算全套状态机。
- **观测与文档**：`autoContinueLog` 的 `abort`/`backoff`/`dock`/`inner`/`stop`/`settle`/`breaker` 事件附带固定枚举 `category`（仅 `gen-retry-exhausted` 或 `invalid-argument-400`，不含原文、邮箱或凭据），`server/runtime-broker.ts` 的 `AutoContinueEvent` 透传白名单校验后的 `category`。账号页 `client/accounts-screen.tsx` 开关说明同步覆盖 `INVALID_ARGUMENT (code 400)` 等可重试生成/请求错误（两态文案保留生成重试耗尽与上限/熔断说明，`numberOfLines` 2→4 以保证 390 宽移动端完整可见；`tests/browser/ui.test.mjs` 新增真实无头浏览器 390 宽布局用例，覆盖开启/关闭两态像素可见、不裁切、无横向溢出）；`OVERVIEW.md` 现时态自动续跑段同步。未发布记录按仓库唯一版本史源契约落在本文件顶部严格独立行 `### Unreleased`（无行尾括注，供后续 `release.mjs 0.8.8` 晋升；`release.mjs`/`check-docs.mjs` 均只认根 `CHANGELOG.md`，且 `OVERVIEW.md` 按 G1-MASTER-02 不得保留 `Unreleased` 标题）。`server/runtime-assets.generated.ts` 经官方 `npm run generate:runtime` 重新生成，`AGY_BRIDGE` 与 `runtime/agy-bridge.mjs` 逐字节同步。
- **先红后绿与回归**：新增 `tests/r150-auto-continue-invalid-arg-400.test.ts` 8 条与 `tests/runtime-fake-acp.mjs` 内层 400 尾文本回放开关；未改生产代码的 `f2eda2b0` 上红基线 `tests 8 / pass 2 / fail 6`（两类守卫型负向与优先级用例本绿），修复后 `8/8` 绿。覆盖单行/带 `⚠️`/裸 `⚠`/大小写/间距/折行命中、正常回复+空行+400 分片流命中、闭合围栏后真实尾文本命中、旧两行特征兼容、真实 `runtime/agy-bridge.mjs` 进程级协议回放、内层连续 400 默认 `maxPerTurn=3` 止损、默认 `breakerMax=6` 熔断、开关关闭不触发与热开启恢复、额度错误/软额度通知/鉴权优先于续跑，以及围栏/引用/正文中部/后续文字/空行粘连散文/其他 400 文案共 29 例不误触发；`autoContinueLog` 类别不含原文与邮箱。真实无头浏览器 `verify:ui` 新增 R150 移动端 390 宽文案用例后 `8/8 PASS`（全量 `npm test` exit 0：核心单元 `tests 3575 / pass 3573 / fail 0 / cancelled 0 / skipped 2`，2 条为与基线一致的既有平台条件跳过；前端结构 `18/18 PASS`；真实浏览器 `8/8 PASS`）；`npm run typecheck`、`npm run build:check`、`node scripts/check-host-compile.mjs --managed-install`、`node scripts/check-requirements.mjs`（`active=36 bindings=302 uiReal=2`）、`node scripts/check-docs.mjs`（`version=0.8.7 history=CHANGELOG.md`）、`node scripts/check-log-sanitize.mjs`（`files=45 sanitizers=6`）与 `node scripts/embed-runtime.mjs --check` 全部 exit 0。

### v0.8.7（2026-12-26）

#### 派单 242-AG-r136 / R136：antigravity-accounts v0.8.6 242 轮深审 3 项一轮根治（AG-1 / AG-2 / AG-3，独立分支 `feat/r136-242-audit-fixes`，版本保持 `0.8.6`）

- **AG-1（高优先数据保全｜`server/ledger-payloads.ts`、`server/state.ts`）损坏账本 `.corrupt-*` 备份引用的外置正文防 GC 误删**：根因是 `StateStore.#handleCorrupt` 将损坏 `state.json` 改名为 `state.json.corrupt-*` 后调用 `#writeAtomic(emptyState())`，而 `#writeAtomic` 仅以新空账本的 `pendingResumes[*].textRef` 调用 `collectGarbageLedgerPayloads`，直接删光备份仍引用的 `ledger-payloads/<sha256>.json` 唯一正文。修复：`server/ledger-payloads.ts` 新增 `CORRUPT_LEDGER_BACKUP_PREFIX`、`extractLedgerTextRefsFromCorruptBackup(raw)`（不依赖 `JSON.parse`/schema，直接按原始文本容错扫描 `"textRef"\s*:\s*"([a-f0-9]{64})"`，schema 非法、半截截断 JSON、美化换行均可提取，非法/截断/大写/非 sha256 形态忽略且绝不抛异常）与 `collectCorruptLedgerBackupTextRefs(dataDir)`（只读同目录 `state.json.corrupt-*` 普通文件；任一匹配备份或目录不可读时返回 `{refs,complete:false}`）；`server/state.ts #writeAtomic` 在 `state.json` 原子 rename 成功后把保护集合并为「候选账本全部活跃 `textRef`」∪「现存损坏备份中容错提取的全部合法 `textRef`」，仅在扫描完整时传入 `collectGarbageLedgerPayloads`，扫描不完整则 fail-closed 跳过本轮载荷删除，GC 异常继续全部吞掉不影响已提交账本。损坏备份存在期间重置与后续普通更新均保留其引用正文 100% 可读，无关孤儿照常回收；备份被移除后不再被引用的孤儿载荷由下一次成功落盘自然 GC，无永久泄漏。
- **AG-2（可选优化｜`OVERVIEW.md`）文档现时态对齐**：顶部新增当前发布 `v0.8.6`（基线 `259ac110…`）与 R136 未发布说明；原 R114/r2/r3 三段明确标注为历史交付记录（交付时版本 `0.8.5`，相关修复已随 `v0.8.6` 发布），不再出现现行“版本保持/仍 `0.8.5`”漂移；额度/通知段共享脱敏口径更新为 R98 终审权威母版 `28e5cc78…`（`shared/private-text-redaction.ts` 190,312 B，PEM 私钥整块 fail-closed）与 560 条共享向量（`dcb110af…`），移除 `475 条`/`224-M` 旧表述；状态订阅段 `requirements.paseo` 现时态底线修正为 `>=0.22.4`，移除旧 `>=0.21.5`。未发布记录按 `scripts/check-docs.mjs` 的唯一版本史源规则落在本文件顶部 `### Unreleased`，`OVERVIEW.md` 不保留任何 `##/### Unreleased` 标题；`node scripts/check-docs.mjs .` PASS（pin=0.22.4 version=0.8.6 history=CHANGELOG.md）。
- **AG-3（可选优化｜`server/account-provider.ts`、`tests/account-provider.test.ts`）消除全量并发壁钟 `<190ms` 假红**：`AccountProviderOptions` 新增可选 `clock?: AccountProviderClock`（`now/setTimeout/clearTimeout`，生产默认 `SYSTEM_CLOCK` 真实系统时钟与定时器，行为零变化），`refreshQuota` 的共享 deadline、单账号 budget 裁剪与 `withTimeout` 全部改用注入时钟。`AG-207C/AG-06` 独立 AbortSignal/超时用例改用确定性手动虚拟时钟与延迟 Promise，不再读取真实墙钟或断言 `elapsed < 190ms`：5 个账号全部发起后健康账号在预算内完成并解除自身超时（healthy signal 不被误 abort），虚拟 79ms 时 3 个挂起账号尚未 abort，恰在虚拟 80ms 三者同时按各自 80ms 预算 abort 且无可挂起定时器，RPC 完成时虚拟总耗时严格 `=== 80ms`（非串行 `3×80=240ms`），原有原 ids 顺序、5 个独立 signal、失败/超时各自 stale 旧额度与健康新值断言全部保留。
- **R136 先红后绿实测（基线未改生产代码 `259ac110b77ffb3a086398b855b7d7bcb026134c`）**：AG-1 新增 `tests/fix242-r136-audit-fixes.test.ts` 两形态端到端红基线 `2 tests / 0 pass / 2 fail`——schema 损坏与半截 JSON 损坏重置后 `.corrupt-*` 备份仍引用但载荷已被 GC 删除，`readLedgerTextPayload` 不可读（`payload … referenced by state.json.corrupt-… must survive the reset GC` / `referenced by a truncated corrupt backup must survive`）；修复后含容错提取单测 `3 tests / 3 pass / 0 fail`。AG-3 新用例在旧代码上红基线 `1 test / 0 pass / 1 fail`（旧实现忽略注入时钟，虚拟 80ms 时没有待触发预算定时器）；修复后 `tests/account-provider.test.ts` 定向 AG-06/AG-207C 用例 `3 tests / 3 pass / 0 fail`。AG-2 文档契约回归含于新文件 `4 tests / 4 pass / 0 fail`。最终门禁（Node v24.24.0）全部 exit 0：`npm run typecheck`、`npm run build:check`（host/installedSdk `0.22.4`、clientBytes `130291`、serverBytes `5827250`）、`node scripts/check-host-compile.mjs --managed-install`（managed-install: OK）、`npm test`（两次全量终跑均 exit 0，全量墙钟 138.7s / 87.9s：核心全量单元每次均 `tests 3561 / pass 3559 / fail 0 / cancelled 0 / skipped 2 / todo 0`，2 条为既有平台条件；前端结构 `18/18 PASS`；真实无头浏览器端到端 `7/7 PASS`）、`node scripts/check-requirements.mjs . --json`（`active=34 retired=0 bindings=287 hybrid=0 manual=0 uiReal=2`，无 warnings/reminders 新增）、`node scripts/check-docs.mjs .`（`pin=0.22.4 version=0.8.6 history=CHANGELOG.md`）、`node scripts/check-log-sanitize.mjs .`（`files=45 sanitizers=6`）与额外 `node scripts/embed-runtime.mjs --check`；重写后的 AG-3 用例另连续 20 轮定向复核 `20/20` 通过（两次全量并发中该用例真实总耗时分别 414.7ms / 132.6ms，虚拟时钟断言均确定性通过）。受保护文件 SHA-256 逐一与基线相等、零改动，工作树干净；完整证据与 `file:line` 见 `artifacts/work-242-ag-r136/report-242-AG-r136.md`。

#### 派单 242-AG-r136-rev / R136-r2：跨机独立审查 6 项集中收口（REV-01~REV-06，在 `377b4f59` 之上严格追加单笔提交，版本保持 `0.8.6`）

- **REV-01（建议｜截断在闭合引号前漏提取）**：`server/ledger-payloads.ts` `extractLedgerTextRefsFromCorruptBackup` 的扫描正则由强制尾引号放宽为 `/"textRef"\s*:\s*"([a-f0-9]{64})(?![0-9a-fA-F])/g`：完整 64 位小写 hex 落盘后紧跟 `"`、EOF（闭合引号未写入）或任何非 hex 截断边界（换行/花括号/其他字符）均提取保护；负向前瞻拒绝后接任意 hex 数字或 `A-F` 的 65+ 位超长串，避免把非法超长值截断误认；63 位不完整值不提取。
- **REV-02 / REV-06（建议 + 可选｜同名符号链接/非普通项 fail-closed + 备份读取上限）**：`collectCorruptLedgerBackupTextRefs` 对任何名称以 `state.json.corrupt-` 开头的目录项先判类型：符号链接、目录、junction、其他非普通/未知类型立即返回 `{refs,complete:false}`，不打开、不跟随目标读取、不把目标内容计入保护集；普通文件再用 `lstat` 复查 regular-file/非符号链接。新增导出 `CORRUPT_LEDGER_BACKUP_SCAN_MAX_BYTES = 64 * 1024 * 1024` 与可选 `CollectCorruptLedgerBackupOptions.maxBackupBytes`；每个备份在 `readFile` 前先 `lstat` 并校验 `size <= maxBackupBytes`，超限、类型异常、`lstat`/读取失败一律 fail-closed `complete:false` 且不返回部分 refs，杜绝异常超大备份一次性读入撑爆内存；正常 6 MiB 级备份（含末尾合法 `textRef`）仍完整读取提取。
- **REV-03（建议｜M2 变异存活：`complete:false` 调用方短路集成回归）**：`tests/fix242-r136-audit-fixes.test.ts` 新增真实 `StateStore.#writeAtomic` 集成用例：写入无活跃引用的外置载荷后，以 `state.json.corrupt-*` 同名非普通目录项令保护扫描 `complete:false`；两次真实 `StateStore.update` 落盘均成功且载荷文件绝未被 GC 删除、`readLedgerTextPayload` 原文逐字可读；移除异常项后扫描恢复 `complete:true`，下一次成功 `update` 才正常回收孤儿。临时删除 `server/state.ts` 的 `if (!backups.complete) return;`（M2 变异）时该用例确定性失败（载荷被删），变异已被杀死。
- **REV-04（建议｜M3a 变异存活：总 deadline 注入时钟钉住）**：`tests/account-provider.test.ts` 新增确定性用例：手动虚拟时钟纪元起点 `1_000_000`（与真实 `Date.now()` 相差远大于 1,000,000ms），注入 `perAccountBudgetMs:100`、`totalBudgetMs:60`；首波 5 个并发账号收到的 `timeoutMs` 参数均为被共享总预算裁剪的 `60`（非 100）；虚拟推进到 t=35 时全部未 abort，放行 early 账号后第 6 个账号同刻进入 lane 且预算仅剩余 `25ms`（`min(100, deadline-clock.now())`）；t=59 时首波余下 4 个与第 6 个共 5 个挂起 signal 均未 abort；再推进 1ms 到 t=60 五者同时 abort、预算定时器清零、early 保持未 abort；RPC 完成虚拟总耗时严格 `===60ms`，响应 ids 顺序稳定、early 新额度 0.75 非 stale、其余 5 个各自 stale 保留旧额度 0.9。仅将 `deadline` 改回 `Date.now() + totalBudgetMs`（M3a 变异）时首波预算变为 100ms、该用例确定性红，变异已被杀死；真实生产代码本已正确消费注入时钟，本项为补齐测试钉住。
- **REV-05（可选｜`OVERVIEW.md` 第 17/45/47 行旧 rollup 残留）**：原 228-A 阶段二、207-C、218-A 三段改写为明确“历史交付记录，后续已随 v0.8.6 发布，当时仅推开发分支”的历史说明，清除旧 `0.8.3`/`487`/`353`/`未发版`/仅推 origin dev 的现时态口吻，保留技术内容并统一指向顶部当前发布 `v0.8.6`、R98 母版与 560 条共享向量；新增 `R136 AG-2 / REV-05` 回归读取 `OVERVIEW.md` 全文，正则全文断言无旧 `0.8.3` 版本、`487`/`353` 旧向量计数与 `未发版` 措辞，并继续禁止 `475 条`/`224-M`/`>=0.21.5`/现行 `0.8.5` 版本保持表述；历史交付记录标记不少于 5 处且旧三段技术主题仍保留。
- **r2 先红后绿/变异/最终门禁实测**：在未改生产代码 `377b4f59` 上仅改测试运行，`tests/fix242-r136-audit-fixes.test.ts` 为 `tests 9 / pass 4 / fail 5`——REV-01（EOF 前截断漏提取）、REV-02（符号链接被静默跳过返 `complete:true`）、REV-03（真实写盘后载荷已被 GC 删除）、REV-06（64 MiB+1 备份未被拒绝）、REV-05（OVERVIEW 全文仍含旧 rollup）均行为性红，既有 3 条 AG-1 与 AG-2 用例保持绿；REV-04 因生产 deadline 已正确消费注入时钟在未改代码上本绿，M3a 变异下 `1 test / 0 pass / 1 fail`；修复后新文件 `9 tests / 9 pass / 0 fail`，provider 定向 `4 tests / 4 pass / 0 fail`；M2 变异下 REV-03 `1 test / 0 pass / 1 fail`。最终全套门禁（Node v24.24.0）全部 exit 0：`npm run typecheck`；`npm run build:check`（host/installedSdk `0.22.4`、clientBytes `130291`、serverBytes `5827952`、compileMs `11671`）；`node scripts/check-host-compile.mjs --managed-install`（`managed-install: OK`、compileMs `34080`）；`npm test`（全量墙钟 122.8s：核心全量单元 `tests 3567 / pass 3565 / fail 0 / cancelled 0 / skipped 2 / todo 0`，2 条为既有平台条件；前端结构 `18/18 PASS`；真实无头浏览器 `verify:ui 7/7 PASS`；新增 REV-01~06 六条与既有 AG-207C/AG-06 重写用例全部 pass）；`node scripts/check-requirements.mjs . --json`（`active=35 retired=0 bindings=293 hybrid=0 manual=0 uiReal=2`，`errors=[] warnings=0 reminders=0`）；`node scripts/check-docs.mjs .`（`PASS antigravity-accounts (pin=0.22.4 version=0.8.6 history=CHANGELOG.md)`）；`node scripts/check-log-sanitize.mjs .`（`files=45 sanitizers=6`）；额外 `node scripts/embed-runtime.mjs --check` exit 0。受保护文件 27 项 SHA-256 与基线逐一相等、零 diff，版本保持 `0.8.6`，工作树干净；详版报告与 `file:line` 见 `artifacts/work-242-ag-r136/report-242-AG-r136-r2.md`。

### v0.8.6（2026-12-25）

#### R98 终审共享私有文本脱敏母版同步与嵌入 runtime 重建（派单 240-H-r4 / R114，随 v0.8.6 发布）

- **权威母版与向量**：R114 经 240-F2 终核放行并入 `dev` 后，经母仓 `node scripts/sync-gates.mjs --apply --repos antigravity-accounts` 仅同步本仓，`shared/private-text-redaction.ts` 对齐经 240-H2 独立终审与 R90 原子晋升的 R98 终审权威母版 **`28e5cc78f501d966bc3b5d29b51a0e6f54c498c1de214569d187a5075fa91c0f`**（`28e5cc78…`，190,312 B）；`tests/fixtures/path-redaction-vectors.json` 保持 560 条向量（SHA-256 `dcb110af…`）。`sync-gates --check --repos antigravity-accounts` PASS：1 repo aligned。
- **runtime 资产重建**：在 `antigravity-accounts` 执行 `node scripts/embed-runtime.mjs`（等同 `npm run generate:runtime`）重新生成 `runtime/private-text-redaction.mjs`（SHA-256 `a49468cfc50942b764c2e245ea57cf357b6d2b5699724d5329f2df7963f177a7`，190,414 B）与 `server/runtime-assets.generated.ts`（SHA-256 `feb792ef107bef71f3947e6f5d2b01ff27bd02fc6d38d80230d82d8c73d7b66b`，321,395 B）；`node scripts/embed-runtime.mjs --check` 退出 0，嵌入运行时与权威母版确定性同源。母版仅收紧私有文本脱敏契约，隐私默认零放宽；版本由零绕过 release 流程推进至 `v0.8.6`，R114 全部功能与回归保持不变。

#### 派单 240-F2 r3｜R114 终审 1 修复引入阻断 + 2 建议闪电清零（追加提交于 `1affd6df` 之上，版本保持 `0.8.5`）

- **R3-R1 隔离态 fail-closed，禁止开闸与 idle 覆盖旧 active 守卫（REQ-33）**：`server/switch-guard.ts` 的 `GateViewInput`/`ProjectionView` 新增显式 `ledgerQuarantined?: boolean` 第三态；`gateOf` 对隔离强制返回 `{blocked:true, allowAgentIds:[]}`，`projectGuard` 返回 `active:true, phase:"recovery", gateBlocked:true, allowedAgentIds:[]` 的保守阻塞投影（仅诊断/返回值，绝不等于无事务 idle）。`server/switch-publisher.ts` 新增 `ledgerQuarantined?: () => boolean` 选项：隔离时走专用 `#republishQuarantined()`，不读取普通 `readCommitted/readDisplay`，强制对真实 `RuntimeBroker.setGate(true,{allowAgentIds:[]})` 闭闸（从显式打开态也会被关回），并跳过 `recordSuccessfulSwitch` 与 `writer.update`，保留磁盘原有 `switch-guard.json`（含旧 epoch、active、draining、txId、lastSwitch）逐字节不变；不再存在隔离期间写 `active:false,phase:"idle",gateBlocked:false` 的路径。`SwitchEngine.initialize()` 对 `isQuarantined` 显式分支仅报告 unknown 凭据信任并触发 `onChanged`（与暂不可读 `unavailable-degraded` U3 策略分离，不伪造成无事务）；`index.server.ts` 的发布者接线读取 `stateStore.isQuarantined`。人工修复账本后 `retryLoadNow` 恢复可用，Publisher 回到正常路径按真实已提交事务重算 gate/guard。
- **Z1 外置载荷引用 GC（REQ-33）**：`server/ledger-payloads.ts` 新增 `LEDGER_PAYLOAD_STALE_TMP_AGE_MS=60min`、`LedgerPayloadGcResult`、`collectGarbageLedgerPayloads(dataDir, activeRefs, options?)`：仅在 `state.json` 原子 rename 成功落盘后由 `StateStore.#writeAtomic` 以该候选账本全部 `pendingResumes[*].textRef` 活跃集合调用；按内容寻址 `<64hex>.json` 仅回收无任何剩余引用的孤儿载荷（同文共享 ref 在最后一条引用移除前绝不误删），清理超过宽限期的随机 `.tmp` 残片并保留新鲜在写残片，忽略非普通文件/外来文件；单文件删除失败或扫描失败全部吞掉，不影响账本提交、交付或重启。
- **Z2 隔离态运维噪声与可见性收口（REQ-33）**：`SwitchEngine.settleTurnOutcome` 在账本 `!isAvailable || isQuarantined` 时静默早退（仅常规 turn.after 生产调用，用户主动 RPC 的 `STATE_LEDGER_QUARANTINED` 明示失败不变）；`index.server.ts` 的 `agent.turn.after` 仅在 `isAvailable && !isQuarantined` 时调用 `settleTurnOutcome/resetSoftSwitchCooldown`，失败回合的 quota-notice/error 分支仍继续走 `recordQuotaStop` 持久 quota-stop spool（不丢运维安全事件）；`ingestBlockedPrompts`/`ingestQuotaStopSpool`/`processResumes` 对隔离态静默早退保留源 spool 待恢复重放。快照 `buildSnapshot` 在 `stateStore.isQuarantined` 时 `phase="unavailable"`、`message` 取容量隔离 `loadNotice.message`、`ready=false`、`switchAllowed=false`，并继续经既有 `ledgerWarning` 横幅暴露，顶栏不再显示绿色空闲。
- **r3 先红后绿与最终实测**：在旧提交 `1affd6df0eb37f0c14b15e568db2152dc711897f` 上新增真实端到端回归 `tests/fix240-r114-r3-quarantine.test.ts` 共 `3 tests / 0 pass / 3 fail`——R3-R1 用真实 `StateStore + SwitchEngine + SwitchPublisher + SwitchGuardWriter + RuntimeBroker` 复现含 active `draining` 事务的 8.4 MiB 不可缩减旧账本启动：真实 broker 由显式 `setGate(false)` 开态被隔离错误留为 `blocked=false`（红），修复后 `blocked=true,allowed=[]` 且预置旧 active 守卫文件逐字节未被覆盖；Z1 移除最后引用后孤儿载荷仍在（红），修复后最后引用移除即回收、共享引用保留、过期 tmp 清理且新鲜 tmp 保留；Z2 隔离态 `settleTurnOutcome` 每回合抛 `StateLedgerQuarantinedError`（红），修复后 hook/engine 静默早退 resolved。最终默认 Windows `TEMP/TMP=C:\Users\ADMINI~1\AppData\Local\Temp` 原样 `npm test` exit 0（66s）：单元 `tests 3557 / pass 3555 / fail 0 / cancelled 0 / skipped 2 / todo 0`（2 条为既有平台条件），前端结构 `18/18 PASS`，真实浏览器端到端 `7/7 PASS`（无内置 Chromium 时按既有夹具回退系统 Edge）；`typecheck`、`build:check`（host/installedSdk `0.22.4`、clientBytes `130291`、serverBytes `5748842`、compileMs `2443`）、`embed-runtime --check`、`check-docs`（pin `0.22.4` version `0.8.5`）、`check-requirements`（`active=33 retired=0 bindings=282 hybrid=0 manual=0 uiReal=2`）、`check-log-sanitize`（`files=45 sanitizers=6`）全部 exit 0。版本保持 `0.8.5`，未修改 `package.json`/`package-lock.json`/`paseo-plugin.json`/`shared/private-text-redaction.ts`/共享向量/生成 runtime；`OVERVIEW.md` 仍按 G1-MASTER-02 不保留 `Unreleased` 标题，现时态 r3 变更写入顶部段落，唯一裸 `### Unreleased` 位于 `CHANGELOG.md`。

#### 派单 240-F2 r2｜R114 独立复审 1 必修 + 1 建议 + 1 可选清零（追加提交于 `13fe7ab3` 之上，版本保持 `0.8.5`）

- **F1-r2-A 历史超限全量无损恢复与非破坏容量隔离（REQ-31 / REQ-32）**：`server/state.ts #recoverOversizedLedger` 先沿用第一阶段把最新可自动投递的 `pending gate-blocked` 尾部幂等写回原始 `blocked-prompts` spool；若仍高于 8 MiB 软预算，第二阶段把所有剩余 `pendingResumes` 的大 `text`（包括 `gateUndeliverable:true`、`dispatchState:"needs-user-check"`、`prepared`/`dispatched`、任意 `origin`）按长度降序无损外置到新受控目录 `ledger-payloads/<sha256>.json`（`server/ledger-payloads.ts`：`version:1, kind:"pending-resume-text", sha256, text`，tmp+原子 rename、文件 0600/目录 0700、内容寻址可幂等重写），账本条目仅以有界 `textRef` 引用正文，`origin/agentId/turnId/gateUndeliverable/dispatchState/lastError/createdAt/gateSeq/originalMessageId/messageId` 等全部字段与人工确认语义留在账本；`pendingResumeSchema` 新增可选 `textRef`。只有内存归一化候选严格 ≤8 MiB（优先 ≤8 MiB−256 KiB 软帽）才写 spool/外置正文并原子重写 `state.json`，后续普通 `update` 与 `commitTransaction` 恢复 100% 可写。`SwitchEngine` 对 gate-blocked 可投递路径按 `textRef` 惰性水合原始正文（`readLedgerTextPayload` 校验文件名/结构/SHA-256），人工 `retryNeedsUserCheck` 后仍原样发送一次；外置正文缺失或校验失败 fail-closed 转 `needs-user-check`，绝不发送空正文。若穷尽 spool+外置后仍 >8 MiB，或磁盘 `state.json` 为普通文件且 >64 MiB 安全解析上限，`#classifyLedger/#tryLoadVariant/#enterQuarantine` 进入显式非破坏隔离态：`isAvailable=false`、`isQuarantined=true`、`loadNotice.kind="capacity-quarantine"`（含原始/剩余字节与提示，经既有 `ledgerWarning` UI 可见，日志仅脱敏字节诊断不含正文）、原文件字节级保留不 rename/不重置/不写入任何半迁移副作用；`update` 抛 `StateLedgerQuarantinedError`（`code="STATE_LEDGER_QUARANTINED"`），`commitTransaction` 返回 `{ok:false,reason:"quarantined",error}`，重启/`retryLoadNow` 仍保持隔离直到人工修复；`corrupt-reset` 只用于真实 JSON/schema 损坏。
- **Z1-r2 `AccountProvider.start()`/同步 `dispose()` 竞态（REQ-32）**：`server/account-provider.ts` 引入 `#generation` 生命周期代际，`dispose()` 递增代际并置 `#disposed=true`；`start()` 捕获代际后在 `mkdir`、清 stale endpoint/socket、`listen` 完成、Unix `chmod`、`#writeEndpoint()` 每个 await 后续点复查 `ownsStart()`。代际失效立即用 `#rollbackFailedStart` 回收刚绑定的监听、已接入 socket、本实例 socket 与部分/完整发现文件并返回；同一实例随后可正常再次 `start()`，零监听/发现文件残留。
- **W1 F2 测试可移植性**：`tests/managed-backend.test.ts` 的 R114 F2 端到端用例不再无条件要求 Windows 默认 TEMP 含 `~` 短名——当前环境确实为 8.3 短名时照常真实启动实测，卷关闭 8.3 时同一用例作为普通长路径启动通过；另增 `isCanonicalWin32Spelling` 确定性向量用例覆盖 `ADMINI~1→Administrator`、`PROGRA~1`、大小写、`\\?\`/`\\.\`/UNC 命名空间与不匹配拒绝，不依赖宿主 TEMP。
- **r2 先红后绿与最终实测**：在旧提交 `13fe7ab3f34bdd5d5298d0dc7686afe749a8c976` 上新增回归——F1-r2 `3 tests / 0 pass / 3 fail`（11 条 `gateUndeliverable` 合法账本装载后仍 8,655,313 B 超限且首次普通更新容量死锁；不可缩减超限被误报 `available=true`；>64 MiB 合法账本被 `corrupt-reset` 自动清空）→修复后最终 F1-r2 文件 `4 tests / 4 pass / 0 fail`（另增外置正文人工重试水合恰好一次回归）；Z1-r2 `1 test / 0 pass / 1 fail`（`start(); dispose()` 同步并发后发现文件仍存在、监听仍可达）→修复后含原 Z1 共 `2 pass / 0 fail`；W1 为测试可移植性调整，纯谓词向量与真实默认短 TEMP 端到端均通过。最终默认 Windows `TEMP/TMP=C:\Users\ADMINI~1\AppData\Local\Temp` 原样 `npm test` exit 0（71s）：单元 `tests 3554 / pass 3552 / fail 0 / cancelled 0 / skipped 2 / todo 0`（2 条为既有平台条件），前端结构 `18/18 PASS`，真实浏览器端到端 `7/7 PASS`（无内置 Chromium 时按既有夹具回退系统 Edge）；`typecheck`、`build:check`（host/installedSdk `0.22.4`、clientBytes `130291`、serverBytes `5744636`）、`embed-runtime --check`、`check-docs`（pin `0.22.4` version `0.8.5`）、`check-requirements`（`active=32 retired=0 bindings=279 hybrid=0 manual=0 uiReal=2`）、`check-log-sanitize`（`files=45 sanitizers=6`）全部 exit 0。版本保持 `0.8.5`，未修改 `package.json`/`package-lock.json`/`paseo-plugin.json`/`shared/private-text-redaction.ts`/共享向量/生成 runtime；`OVERVIEW.md` 仍按本仓 G1-MASTER-02 不保留 `Unreleased` 标题，现时态变更写入顶部段落，唯一裸 `### Unreleased` 位于本节所属 `CHANGELOG.md`。

#### 派单 240-AA-fix｜R114 `antigravity-accounts` 3 项终审缺陷根治（独立分支 `fix/r114-aa-audit`，版本保持 `0.8.5`）

- **F1 状态账本容量预算与 spool 反压（REQ-03 / REQ-31）**：`StateStore.#writeAtomic` 在创建临时文件前按 `Buffer.byteLength(JSON.stringify(validated), "utf8")` 校验真实 UTF-8 字节数，硬上限 `MAX_BYTES = 8 MiB`；超限抛出可识别 `StateCapacityError`（`code: "STATE_CAPACITY_EXCEEDED"`），`update` 不替换内存、不落盘，`commitTransaction` 返回 `{ ok:false, reason:"capacity", error }` 且不进入 `io` 重试。`ingestBlockedPrompts` 以 `PENDING_LEDGER_BUDGET_BYTES = MAX_BYTES - 256 KiB` 与 `PENDING_LEDGER_BUDGET_ENTRIES = 2048` 为入账软上限（为派发标记/结算/sentKeys 等关键小更新预留余量，并防止海量极小消息占满队列）；合入会超限时在该条停止并保留它及其后全部原始 spool（按拒绝顺序），绝不 ack 删除；仅成功入账/去重的前缀 ack。旧版已写入的 >8 MiB 但 JSON/schema 合法的账本仍可读（≤64 MiB 恢复上限），先把最新的可投递 gate-blocked 尾部幂等写回受控 `blocked-prompts` spool，再原子重写 ≤ 预算的 `state.json`，不报 `corrupt-reset`、不丢待补发消息；`AccountProvider`/`SwitchEngine` 既有恰好一次、逐会话保序与 `sentKeys` 去重不变量保持不变。
- **F2 Windows 8.3 短路径安全核验（REQ-01 / REQ-31）**：`server/managed-backend.ts` `requireSafePath` 在 Windows 上先对 `resolve(path)` 从卷根/UNC 根逐段 `lstat`，任一段为 symlink/junction 等 reparse point 立即以 `CONFIGURATION: unsafe managed-tools path` 拒绝；最终对象类型与文件 `nlink === 1` 校验保留。随后仍调用 `realpath`，并以 `isCanonicalWin32Spelling` 校验规范长路径：大小写不敏感、剥离 `\\?\` / `\\.\` 命名空间、卷/UNC 段对应、仅允许目标段为合法 DOS 8.3 短别名（如 `ADMINI~1` → `Administrator`）；POSIX 继续逐字节相等。真实 symlink、junction 祖先、`managed-tools` 本身为 junction、硬链接配置文件全部继续拒绝；默认 Windows `TEMP=C:\Users\ADMINI~1\AppData\Local\Temp` 不改 `TEMP/TMP` 即可启动 ManagedBackend。
- **Z1 `AccountProvider.start()` 部分启动回滚（REQ-05 / REQ-31）**：listen 成功后的 chmod / `#writeEndpoint()` 任一步失败统一进入 `#rollbackFailedStart`：先置 `#server = null`、销毁已接入 socket、`await server.close()`、Unix 删除本实例 socket、按 token 仅清理本实例的发现文件，再重抛原始错误；`account-provider.json` 被同名目录占位导致首次失败后，清除障碍即可用同一实例重试成功并正常服务。
- **先红后绿（基线 `2ab8645c2862fd946ab88efd3d7f71a9c3d80458`，默认 Windows `TEMP/TMP` 未改）**：F1 新增 4 例红基线 `0 pass / 4 fail`（写入器接受 8.65 MiB、commit 接受超限、11/11 全部入账 spool 被清空、重开旧账本 `corrupt-reset`）→修复后 `4 pass / 0 fail`；F2 新增 3 例红基线 `2 pass / 1 fail`（8.3 短路径启动在 `requireSafePath` 报 CONFIGURATION，symlink/junction 与硬链接拒绝两例本来通过）→修复后 `3 pass / 0 fail`；Z1 新增 1 例红基线 `0 pass / 1 fail`（重试抛 `account provider already started`）→修复后 `1 pass / 0 fail`。修复后默认 Windows `TEMP/TMP` 原样 `npm test` exit 0（终跑 65s）：单元 `tests 3548 / pass 3546 / fail 0 / cancelled 0 / skipped 2 / todo 0`（2 条为既有平台条件），UI 结构 `18/18 PASS`，真实浏览器 `verify:ui 7/7 PASS`（无内置 Chromium 时按既有夹具回退系统 Edge）；`typecheck`、`build:check`、`embed-runtime --check`、`check-docs`、`check-requirements`（active=31 retired=0 bindings=273 hybrid=0 manual=0 uiReal=2）、`check-log-sanitize` 全部 exit 0。未修改 `package.json`、`package-lock.json`、`paseo-plugin.json` 版本（保持 `0.8.5`），未改 `shared/private-text-redaction.ts` 与共享脱敏向量。

### v0.8.5（2026-12-25）

#### R76 终审共享脱敏母版同步（派单 258-C，仅推 `origin/dev`）

- **终审母版与向量对齐**：经 `node scripts/sync-gates.mjs --apply --repos session-workbench,archived-session-cleanup,antigravity-accounts`，`shared/private-text-redaction.ts` 更新为全舰队终审权威母版 **`8d87cd8229261e8ac6f418ca1302c677956d0cc1e108b0af4896ad2806face6a`**（`8d87cd82…`），`tests/fixtures/path-redaction-vectors.json` 保持 560 条向量（SHA-256 `dcb110af…`）；`sync-gates --check` 三仓对齐。
- **runtime 资产重建**：执行 `npm run generate:runtime`（`node scripts/embed-runtime.mjs`）同步更新 `runtime/private-text-redaction.mjs`（SHA-256 `6e60c925…`）与 `server/runtime-assets.generated.ts`，`node scripts/embed-runtime.mjs --check` 退出 0，生成运行时与 `shared/private-text-redaction.ts` 经确定性类型剥离保持同源一致。
- **定向验证**：12 个脱敏与 runtime 定向测试文件 2824/2824 通过，`typecheck`、`build:check`、日志脱敏/需求/文档门禁通过。开发期未改版本号、`main`/tag，未安装或重载插件。

### v0.8.4（2026-12-25）

#### 派单 228-A 阶段二（228-M 母版精准同步至 487 向量、runtime 重建、SDK 诊断日志默认 `pathMode:"all"` 与 PEM 整块端到端回归；提交并推送 `origin dev`，版本保持 0.8.3）

- **精准同步（仅两仓）**：在 `paseo-plugins-repos` 执行 `node scripts/sync-gates.mjs --apply --repos agent-evolver,antigravity-accounts`（exit 0，`apply complete: 2 repo(s)`，未改顶层 `scripts/` 或其他 8 仓）：`shared/private-text-redaction.ts`（SHA-256 `13a1fb26…`，103810B）、`tests/fixtures/path-redaction-vectors.json`（`a494b1f3…`，475→487 条，新增 12 条 `d228m-*`）与母版一致；`server/local-daemon-connection.ts`（`c779a7e2…`）同步 228-M。`npm run generate:runtime` 重建 `runtime/private-text-redaction.mjs` 与 `server/runtime-assets.generated.ts`，`node scripts/embed-runtime.mjs --check` PASS（仅 Node ExperimentalWarning）。
- **ASC-2 端到端**：`createSanitizedSdkLogger` 默认 `pathMode:"all"`，真实日志出口对 Error.message 与顶层 msg 将 `/etc/...`、`/opt/...`、`C:\ProgramData\...`、自定义盘符 `D:\...`、UNC `\\fileserver\...` 等非主目录绝对路径统一遮为 `[路径已隐藏]`，主目录为 `~`，凭据与 PEM 私钥整块为 `<REDACTED>`，邮箱仍经共享扫描器；显式 `pathMode:"home"` 才恢复旧的非主目录路径可读诊断，直接导出 `redactAndCapLog(value,maxLen?,homeDir?)` 的签名与默认 `"home"` 行为保持不变。合成 PEM 闭合块（含 12 字 `<32` 末行 `LU07IE5PVCA=`）在 Error.message、非敏感对象值、顶层 msg 中均整块变单个 `<REDACTED>`；未闭合截断态 fail-closed 整块遮蔽，零 BEGIN/END/PRIVATE KEY/体行/末行泄漏。新增 `tests/fix228a-ag-sdk-logger-228m.test.ts` 3 条先红后绿：初跑因路径后英文尾词保留范围预期过宽 1 条失败，按母版真实“路径段连同尾部英文词一并遮蔽”的精确占位收紧期望后 3/3 绿（仅测试期望修正，未改产品代码/未放宽隐私断言）。
- **硬编码 475→487 维护（只改计数/标题/注释）**：`tests/fix218a-ag-email-redaction.test.ts` 顶部注释补 `487 at 228-M`；母版同步用例标题改为 `228-M master sync: AG repo fixtures carry all 487 vectors (217-M/220-M/224-M/228-M groups)`，`vectors.length` 与唯一 id 数量断言 475→487（消息 224-M→228-M）；220-M 出口回归标题更新为 `487-vector 228-M master`，跨六出口精确输出/幂等/零泄漏断言全部保留。`REQUIREMENTS.md` 全部 active 绑定同步更新，REQ-23 历史 475 记录保留历史。
- **487 向量在 AG bridge 折叠/截断契约下的测试 oracle 适配**：首轮 AG 全量在 `tests/path-redaction-vectors.test.ts` 的 3 条新增多行向量失败（2672 tests / 2667 pass / 3 fail）：`d228m-pem-rsa-private-key-crlf` 期望保留 CRLF，`d228m-pem-certificate-preserved` 与 `d228m-pem-public-keys-preserved` 期望保留多行证书/公钥；AG `runtime/agy-bridge.mjs` 自 144-A 起的既有单行契约会先脱敏再把折行/空白折叠为单行，`redactDiagnostic` 硬截 180 字无省略号、`sanitizeLogText` 超 200 字截 200 加 `…`（公钥负对照未截断折叠全文 390 字，180 字上限只完整容纳第一块公钥 + 第二块前缀）。未改生产 bridge 契约、向量或任何禁用词/幂等断言：仅在该测试用同一权威 runtime 模块按 bridge 完全相同选项算未截断折叠脱敏全文，断言实际 bridge 输出逐字等于公开文档化的截断；每条 `mustContain` 必须在未截断全文命中，凡落在 180/200 字内的期望仍须原样出现在截断输出中。修正后 `path-redaction-vectors.test.ts` 定向 1948/1948 pass；按主控调整（为解除对后续工作的阻塞）取消排队的最终 AG 全量 `228a-stage2-ag-full-r2`，全量未在最终内容上跑完，留待 229 重写/发版前必跑。最终定向门禁、受影响测试与 `verify:ui`（7/7）全部 0 失败。
- **文档**：`REQUIREMENTS.md` 新增 REQ-25、顶部现时态改为阶段二完成并记录两仓 `origin dev` 提交推送；`OVERVIEW.md` 新增 228-A 阶段二段；本文件新增阶段二条目并保留阶段一历史。证据 `artifacts/self-check-204/fix-228a/`（不入 Git）。

#### 派单 228-A 阶段一（AG-1 SwitchGuardWriter 入队 ticket；阶段一仅改工作树，已随阶段二合并提交并推送 `origin dev`，版本保持 0.8.3，证据 `artifacts/self-check-204/fix-228a/` 不入 Git）

- **根因（AG-1）**：`server/switch-guard.ts` 旧实现只用一个内容字符串 `#queuedContent` 表示在途/排队，`finally` 以 `#queuedContent === content` 清空。上一已写态 P 在盘；快速 `update(A)→update(B)→update(A)` 入队 `[A1(在途),B,A2]`；A1 因 ENOSPC 失败时 `#queuedContent===A` 实为 A2 设置却被误清为 null，但 B/A2 仍在队列。此时回滚到 P 调用 `update(P)`：`P===#lastWrittenContent`、`#queuedContent===null`、非活动态无心跳 → 被节流丢弃；随后 B、A2 成功写入，磁盘最终留下过期 `active:true, phase:"draining", gateBlocked:true`，下游会把已释放切号误判为进行中。
- **修法**：新增单调递增 `#latestTicket`；每次真正入队分配 `const ticket = ++this.#latestTicket`；`finally` 仅当 `ticket === this.#latestTicket` 才清 `#queuedContent`。最新入队在途/排队期间 `#queuedContent` 持续非空，节流绝不吞掉回退 P；旧 ticket 的失败 A1 不再误清同内容新 A2 的占位。相同最新内容合并、心跳节流、失败 warn 节流、dispose 释放态等既有契约不变。
- **回归**：新增 `tests/fix228a-ag-switch-guard-ticket.test.ts`（真实 `SwitchGuardWriter` + 注入 `renameFn` 闸门：首写 ENOSPC、队列 A/B/A、B 在途时回退 P，放行后 `flush()`）。旧代码尝试序列缺最后一次 idle 且磁盘最终为过期 active（红）→修复后尝试序列 `idle, draining:["s1"], draining:["s2"], draining:["s1"], idle`，最终磁盘与初始 P 基线逐字节一致且仅 1 条非致命 warn（绿）。既有 `r37-switch-guard`、`fix224a-ag-settle-gate-after-ready`、`audit-145-ready-settlement`、`active-poll-guard` 合并定向 36/36 绿。同步 `REQUIREMENTS.md` 新增 REQ-24 与 `OVERVIEW.md`；证据 `artifacts/self-check-204/fix-228a/`（不入 Git）。

#### 派单 224-A 阶段二（224-M 母版同步、AG-01 自由文本回调接入、AG-02 取消落定先落盘后放闸；提交并推 origin dev，版本保持 0.8.3）

- **224-M 母版精准同步**：执行 `node scripts/sync-gates.mjs --apply --repos agent-evolver,antigravity-accounts`（exit 0，仅写两仓，未改顶层 `scripts/`），`shared/private-text-redaction.ts` 与 `tests/fixtures/path-redaction-vectors.json` 更新为 224-M，向量 444→475；`npm run generate:runtime` 重新生成 `runtime/private-text-redaction.mjs` 与 `server/runtime-assets.generated.ts`，`node scripts/embed-runtime.mjs --check` PASS。母版本体与其长密钥/截断安全契约未做任何修改。
- **AG-01 阶段二（必修）**：`server/notifications.ts` 删除本地 ASCII `EMAIL_IN_TEXT` 正则及 `safe.replace(...)` 后处理，`maskEmails(text)` 现为唯一委托 `redactPrivateText(String(text ?? ""), { mode:"all", redactEmails:true, emailPlaceholder:(address) => maskEmail(address) })`。阶段一修好的边界保持：自动切号成功两个账号字段、额度耗尽账号字段、失败无 detail 回退目标均只经 `maskEmail` 一次；仅显式失败 `detail` 自由文本走母版扫描器回调，不再出现已部分打码令牌二次打码。
- **AG-01 回调与长密钥契约**：母版对每个识别出的完整地址（含引号内部 `@`/空格/转义、atext、EAI、混写 IDN、版本前缀真实域名、IPv4/IPv6 域字面量）恰好回调 `maskEmail` 一次并按返回值原样写入；随后照常经过 `redactLongSecretRuns` 与截断。实测并固化：超长本地部 32/40/64 及引号 40 经 `maskEmail` 为 `aaa***aa@…`/`"aaa***aa"@…`，`***` 打断长 run 不被误伤；多标签总长 ≥32 但各标签 <32 的域名完整保留，31 字符单标签保留；单标签连续 ≥32 字符（含连字符 run）的保留域名由长密钥兜底输出 `a***@[REDACTED].example.com`/`aaa***aa@[REDACTED].example.com`，仅该标签被兜底、其余标签与打码本地部保留。主控裁定此为 224-M 防回调绕过凭据兜底的既定安全契约、非缺陷，母版不改。
- **AG-01 先红后绿**：新增 `tests/fix224a-ag-free-text-callback.test.ts` 8 条（短本地部/标点、引号含空格/内部 `@`/转义、atext `& !`、EAI/混写 IDN/版本前缀真实域名、IPv4/IPv6 零 IP、超长本地部与多标签域名保真、单标签 ≥32 契约 `[REDACTED]`、真实 `AccountNotifier` 失败 detail 复合形态、源码无本地正则接线）。旧阶段一实现上该新文件 + `fix224a-ag-notification-email-mask` + `notifications.test.ts` 共 24 条 **17 pass / 7 fail**（旧实现自由文本漏遮引号/EAI/域字面量、长本地部先被长密钥误伤为 `[REDACTED]@…`、单长标签输出 `alice@[REDACTED]`、接线仍含 `EMAIL_IN_TEXT`）；切换母版回调后 **24/24 pass**（新文件 8/8；阶段一 7 条用户可见出口与既有 9 条通知测试全部保持绿）。
- **AG-02 同类根因收口（取消路径）**：主控复核发现 `#abortByUserCancel`、`#abortSoftSwitch` 与 `#settleSwitchSuccess` 同样是先 `#setGate(false)` 再 `await #saveTx(...)`。`server/transaction.ts` 新增 `#settleCanceled(tx, detail)`：构造 `phase:"canceled", retryable:false, detail, completedAt:this.#now()` → `await #saveTxIfCurrent(canceled, tx.id)`（原子复核未销毁/同 id/非终态、读回确认持久化生效）→ 仅 `saved===true` 后再次读取 `this.transaction` 确认 `!disposed && current.id===canceled.id && current.phase==="canceled" && current.completedAt===canceled.completedAt` → `this.#setGate(false)` → `this.#triggerResumes("all")`。两处 abort 统一委托该函数，各自 detail 与触发范围不变；写盘抛错/返回 false/复核失败均不提前放闸、不续跑，抛错交既有调用方（自动路径 `#handleJobFailure` 保存 recovery）。阶段一报告的相邻观察至此收口。
- **AG-02 取消先红后绿**：`tests/fix224a-ag-settle-gate-after-ready.test.ts` 追加两条真实 `SwitchEngine`+`StateStore`+`RuntimeBroker`+`SwitchGuardWriter` 写失败回归，在 `canceled` 落盘注入 ENOSPC：用户 `cancelWaiting()`→`#abortByUserCancel`、运行中会话 softSwitch→`#abortSoftSwitch`。旧代码两条均红（真实 `broker.isBlocked()` 已被提前打开为 `false`）；修复后两条绿：写入命中 1 次，账本经 job-failure 留 `phase:"recovery"` 同原 id，`broker.isBlocked()===true`、`allowedAgentIds()===[]`、无成功事实、零续跑发送，`writer.flush()` 后守卫 `active:true, phase:"recovery", gateBlocked:true, allowedAgentIds:[], txId=原 id, lastSwitch:undefined`。与阶段一 AG-02 两条、`audit-145-ready-settlement` 9 条、`fix218a-ag-z2-01-gate-rollback` 3 条、完整 `transaction.test.ts` 联合定向 **90/90 pass**（既有正常取消/软切放弃落 canceled 后放闸的回归全部保持）。
- **母版同步后的测试维护**：`tests/fix218a-ag-email-redaction.test.ts` 夹具计数/标题 444→475（新增 224-M 组存在断言），`220-M` 出口回归在 475 向量 224-M 母版下仍精确通过；`tests/error-log-funnel-wiring.test.ts` 接线断言由旧 `redactEmails:false` 更新为共享母版 `redactEmails:true` + `emailPlaceholder:(address)=>maskEmail(address)` 且无 `EMAIL_IN_TEXT`。`tests/path-redaction-vectors.test.ts`（475 条×显示/日志/bridge/runtime）等定向 1967 条全绿。
- **阶段二全套门禁（重生成与重型套件经 `artifacts/self-check-133/suite-lock.mjs` 排队）**：`npm run generate:runtime` exit 0；`node scripts/embed-runtime.mjs --check` PASS；`npm run typecheck` exit 0；`npm run build:check` PASS（host 0.22.4、UI 契约 clean）；`node scripts/check-host-compile.mjs --managed-install` exit 0（manifest build `npm ci --omit=dev` OK）；全量 `npm test` exit 0——主套件 `tests/*.test.ts`+`*.test.mjs` **2620 tests / 2618 pass / 0 fail / 2 skipped**（既有平台条件跳过：Windows named-pipe 等），`test:ui-structure` **18/18 pass**，`verify:ui` 真实浏览器 **7/7 pass**；`check-requirements.mjs` PASS `active=23 bindings=222`；`check-docs.mjs` PASS；`check-log-sanitize.mjs` PASS；`node scripts/sync-gates.mjs --check --repos agent-evolver,antigravity-accounts` exit 0（agent-evolver PASS、antigravity-accounts PASS、2 repo(s) aligned、0 violations）。全套日志在 `artifacts/self-check-204/fix-224a/stage2/`（不入 Git）。

#### 派单 224-A 阶段一（AG-02 先落盘后放闸、AG-01 通知部分打码第 1 点；仅改 dev 工作树，不提交/不推送，版本保持 0.8.3）

- **AG-02（必修）根因**：`server/transaction.ts` `#settleSwitchSuccess` 先同步 `this.#deps.setGate(false)`（真实 broker 立即向所有 bridge 放行）再 `await persist(settled)`；ready 写入抛 ENOSPC/EPERM 或返回 false 时调用方/`#handleJobFailure` 只把账本留在 recovery，从不回收闸门，导致“broker 已放行、账本仍 recovery”。154-C 依据核查：`f1b394f` 只是把四处既有出口收口到唯一落定函数，`f1b394f^:server/transaction.ts` 的 `settleSuccess`、两处自动隔离与 `skipUnverifiedRecovery` 原本即为先 `setGate(false)` 再 await 保存；154-C 报告 §9.2 仅记录该顺序，无必须先放闸的运行时依据。重启安全性：`initialize()` 对持久化 `phase:"ready"` 走 `else` 收尾分支 `#setGate(false)` 并 `#notifySwitchSucceeded(tx)` 按事务编号幂等补写，故 ready 已落盘而放闸前崩溃时重启能正确放开。
- **AG-02 修法**：`#settleSwitchSuccess` 构造唯一 `phase:"ready"` 的 `settled` → `await persist(settled)`/`#saveTxIfCurrent` → `if (!saved) return null;`（闸门保持原关闭态及白名单）→ 再次读取 `this.transaction` 确认未销毁且 `id/phase==="ready"/completedAt` 仍是刚保存的这条 ready 事务（否则直接放弃，不放闸/不写事实/不续跑）→ 直接 `this.#deps.setGate(false)` 并同步 `#gateState` 镜像 → `#notifySwitchSucceeded(settled)` → `#triggerResumes("all")`。保存抛错仍交既有失败路径（手动路径向调用方抛出、自动路径 `#handleJobFailure` 转 recovery），因从未放闸而无需回滚开闸动作。
- **AG-02 先红后绿**：新增 `tests/fix224a-ag-settle-gate-after-ready.test.ts` 两条用真实 `SwitchEngine` + 真实 `StateStore` + 真实 `RuntimeBroker` + 真实 `SwitchGuardWriter`（与 `index.server.ts` 同型接线），在 ready 落盘注入 ENOSPC：手动 `skipUnverifiedRecovery` 失败后 broker 仍 `isBlocked()===true`、`allowedAgentIds()===["s1"]`，磁盘恢复后重试才放闸、写 `lastSwitch`、续跑 1 条；`maybeAutoRecover` 第二轮自动隔离写失败由 `#handleJobFailure` 转入内存/落盘 recovery 后 broker/白名单/守卫 (`active:true, phase:"recovery", gateBlocked:true, allowedAgentIds:["s1"], txId=原 id, lastSwitch=undefined`) 与账本一致。既有 `tests/audit-145-ready-settlement.test.ts`：`154-C/READY-1` 源码约束按新契约改为 `await persist < if(!saved)return null < 再次确认当前 ready 事务 < setGate(false) < #notifySwitchSucceeded < #triggerResumes("all")`；`154-C/FAIL-1`（自动恢复）与 `154-C/STALE-1`（落定返回 false）补闭闸与白名单断言。旧代码红基线 11 条中 5 红（FAIL-1、STALE-1、READY-1、两条新回归均实测 broker/模拟 gate 已被打开为 false）；修复后连同 `tests/fix218a-ag-z2-01-gate-rollback.test.ts` 3 条共 14/14 绿。证据 `artifacts/self-check-204/fix-224a/antigravity-accounts/red-AG-02-settle-gate.log`、`green-AG-02-settle-gate.log`。
- **AG-01（必修，阶段一只做第 1 点）根因**：`server/notifications.ts` `maskEmail` 对 `local.length <= 5` 直接原样返回本地部且始终保留完整域名（`alice@example.com`/`bob@example.org` 明文进成功与额度推送），失败正文与额度推送绕过统一部分掩码；`maskEmails` 仅 ASCII 局部正则配合该函数，短本地部同样明文。
- **AG-01 阶段一修法**：`maskEmail` 改为 `splitAddress` + `maskLocalPart`：引号本地部按反斜杠奇偶找未转义闭合引号后的 `@` 为分界（内部 `@`/转义引号/空格留在本地部），其他形态取最后 `@`；本地部按 Unicode 码点计数，任何长度均打码——≤5 只留首字符 + `***`，>5 保持既有首 3 + `***` + 尾 2；引号内容同一规则并保留成对引号，普通域名原样保留（含连字符后缀、IDN），`[IPv4/IPv6]` 域字面量整体替换为 `[域名已隐藏]` 不输出 IP。`notifyAutoSwitchResult` 失败分支改为结构化目标字段只在无 detail 回退模板内经 `maskEmail` 一次、显式 detail 才走 `maskEmails`，修复首次转绿暴露的二次打码（`bac***nt@example.test` 的后缀 `nt@…` 被新短本地部规则再掩成 `bac***n***@…`）。`maskEmails` 阶段一保留本地 `EMAIL_IN_TEXT` 仅处理普通 ASCII 自由文本并委托加固后的 `maskEmail`；按派单，删除该正则、改用 224-M 将为共享母版增加的“每地址回调替换文本”能力在阶段二完成，本阶段未改 `shared/private-text-redaction.ts`、`runtime/private-text-redaction.mjs`、`server/runtime-assets.generated.ts`、向量夹具或 `scripts/`。
- **AG-01 先红后绿**：旧 `notifications.ts` 上新 `tests/fix224a-ag-notification-email-mask.test.ts` 7 条全红（`maskEmail("alice@example.com")` 原样、EAI/引号/域字面量整封原样、成功推送正文 `已从 alice@example.com 切换到 bob@example.org`、额度正文 `alice@example.com 的额度已耗尽`、失败 detail `bob@example.test`/`alice@example.org` 明文、`maskEmails("a@b.cc")` 原样）；`tests/notifications.test.ts` 按新契约更新的短本地部期望同样红。修复后首次复跑 16 条中 15 绿 1 红（回退模板双重打码），拆分结构化字段/自由文本后最终 16/16 绿（含 `tests/notifications.test.ts` 原长本地部 `fir***ag`/`two***me`/`lon***me`/`bac***nt` 断言全部保留）；`tests/home-redaction-ag-r1.test.ts` 定向绿。证据 `red-AG-01-email-mask.log`、`green-AG-01-email-mask.log`。
- **横扫**：`server/notifications.ts` 三出口已全部经加固 `maskEmail`/`maskEmails`；结构化账号字段（成功 prior/target、额度 email、失败回退 target）均单次 `maskEmail`，不再有已部分打码令牌回流自由文本扫描；`error-log.ts` 的 `maskEmails` 走共享母版整封占位（非本通知出口语义），`account-provider` 日志沿用；`server/transaction.ts` 其余 `setGate(false)` 出口（取消/软切放弃/首次落定之外）仍属独立既有语义，不属成功落定函数，未改。未验证项：自由文本中引号/EAI/域字面量等特殊形态的整封识别与部分打码留待阶段二母版回调落地后补测；阶段二尚未执行提交/推送/全套门禁。

#### 派单 220-A 阶段二（220-M 共享脱敏母版同步、runtime 重建与 444 向量回归；仅推 origin dev，版本保持 0.8.3）

- 经 `sync-gates --apply --repos antigravity-accounts` 同步 `shared/private-text-redaction.ts`（SHA-256 `f165b1e5…`）与 `tests/fixtures/path-redaction-vectors.json`（SHA-256 `a711ddcb…`，444 条）；`node scripts/embed-runtime.mjs` 重建 `runtime/private-text-redaction.mjs` 与 `server/runtime-assets.generated.ts`，`embed-runtime --check` 通过。
- `tests/fix218a-ag-email-redaction.test.ts` 既有脱敏测试补 220-M 组：服务器三出口、生成 runtime 与真实 bridge 对 `"alice@example.com"@example.org`、`user@[192.168.1.1]`、`alice@example.网站优化`（保留“优化”）、`alice@example.mov`、`clip@2x.mov`（原样）精确输出且幂等；旧 217-M 副本先红，同步后绿；向量计数更新 444（历史 218-A 的 353 记录不改）。`tests/path-redaction-vectors.test.ts` 适配 AG 既有公网 IPv4 打码对 6 条畸形/未闭合域字面量向量更严输出 `[ip-redacted]`（生产同式显式映射期望，仍逐条 mustContain/mustNotContain/幂等，1776/1776 绿）。证据 `artifacts/self-check-204/fix-220a/stage2/`（不入 Git）。


#### 派单 220-A 阶段一（AG-Z2-01-R1：回滚释放后刷新 switch guard；未发版，仅改 dev 工作树不提交不推送）

- `server/transaction.ts` `#releaseReservation(token)` 在 token 匹配清空后调用 `onChanged`，生产 `onChanged -> refreshSwitchGuard` 于 `inFlight=false` 后落盘最终状态；`startSwitch` 保持先恢复 broker 再在 finally 释放 reservation 的单飞顺序，其他仅释放 reservation 的出口（retryRecovery/skipUnverifiedRecovery/maybeAutoRecover/markSessionReloaded）统一经此刷新。
- `server/switch-guard.ts` `SwitchGuardWriter.update` 仅在 `#queuedContent === null` 时按上次已写内容节流，防止 rollback -> idle 的回退快照被丢弃而让在途 active 快照成为最终盘面。
- `tests/fix218a-ag-z2-01-gate-rollback.test.ts` 改为真实 `RuntimeBroker` + `deriveSwitchGuardState` + `SwitchGuardWriter` 落盘断言 3 条：旧代码 2 红（最终 guard active:true/switching、markSessionReloaded 后 active:true）→修后 3/3 绿；相关 `tests/transaction.test.ts`、`tests/r37-switch-guard.test.ts` 93/93 绿。证据 `artifacts/self-check-204/fix-220a/antigravity-accounts/`（不入 Git）。


#### 派单 218-A（217-M 母版同步、runtime 重建、新邮箱形态回归与 AG-Z2-01 闸门回滚；未发版，仅推 origin dev）

- 经 `sync-gates --apply --repos antigravity-accounts` 同步 217-M 共享脱敏母版 `shared/private-text-redaction.ts` 与 353 条向量（`tests/fixtures/path-redaction-vectors.json`）；`node scripts/embed-runtime.mjs` 重新生成 `runtime/private-text-redaction.mjs` 与 `server/runtime-assets.generated.ts`，`embed-runtime --check` PASS；版本保持 `0.8.3`。
- 新增 `tests/fix218a-ag-email-redaction.test.ts` 3 条：`maskEmails`/`sanitizeLogText`/`sanitizeDisplayText`、生成 runtime 模块与真实 `runtime/agy-bridge.mjs` 的 `redactDiagnostic`/`sanitizeLogText` 对 `alice@example.com-please`（及 `-oncall`/`-2fa`/`--retry`/多词后缀）、`alice@example.中国`（及 `alice@sub.例子.公司`、CJK 紧邻）、RFC 5322 atext（`alice&bob@example.com` 等）与引号本地部（`"alice ops"@example.com`）整封遮蔽并保留外部标点/后缀、幂等、零残片；`icon@2x.webp`/`left-pad@1.3.0-rc` 保持可读。旧 runtime 生成件上 bridge/runtime 断言先红（`artifacts/self-check-204/fix-218a/red-218a-ag-redaction-and-gate.log`），重建后 127/127 定向绿（`green-218a-ag-redaction-and-gate.log`）。
- **AG-Z2-01**：`server/transaction.ts` 的 `TransactionDeps` 新增可选 live `getGate`，`SwitchEngine` 以 `#setGate` 单一漏斗记录 gate/allowed 镜像，`#snapshotGate`/`#restoreGate` 在 `startSwitch` 关闭闸门前记录原状态；首个 `#saveTx` 拒绝且未交接 job 时立即回滚并刷新跨插件 switch guard；`index.server.ts` 用真实 `broker.isBlocked()/allowedAgentIds()` 注入 `getGate`。新增 `tests/fix218a-ag-z2-01-gate-rollback.test.ts` 2 条对抗回归（真实 `RuntimeBroker`）：写盘拒绝后 `broker.isBlocked() === false`、无 allow-list 残留、reservation 释放、账本未变、guard 刷新两次、重试可恢复；原本 blocked+allow-list 前态原样恢复。旧代码红 → 修复后绿（同一 red/green 日志）。REQ-19 与绑定入档。

#### 派单 215-A（EMAIL-01 共享母版同步与 AG 运行时重建；未发版，仅推 origin dev）

- 经 `sync-gates --apply --repos antigravity-accounts` 同步 213-M 共享脱敏母版 `shared/private-text-redaction.ts` 与 292 条向量（`tests/fixtures/path-redaction-vectors.json`）；版本保持 `0.8.3`，未改 `main`/tag/发布。
- `runtime/agy-bridge.mjs` 的 `redactDiagnostic`/`sanitizeLogText` 继续唯一委托生成的共享模块（无本地邮箱补偿正则），补充 213-M 规则注释：邮箱线性扫描先裁出尾部 `.`/`-` 再做 TLD 校验，整封邮箱先于 ≥32 长秘密串启发式遮蔽，`icon@2x.webp` 等资产倍率与 `left-pad@1.3.0-rc` 等版本坐标不误伤；保留显示级 180 字与日志级 200 字+省略号截断，且脱敏严格先于截断。
- `node scripts/embed-runtime.mjs` 重新生成 `runtime/private-text-redaction.mjs` 与 `server/runtime-assets.generated.ts`（嵌入最新 bridge 与生成模块），`embed-runtime --check` PASS。
- 新增 `tests/fix215a-ag-email-redaction.test.ts` 4 条（先红后绿：旧生成 runtime bridge 3/4 红 → 重建后 4/4 绿）：`maskEmails`/`sanitizeLogText`/`sanitizeDisplayText` 与 bridge `redactDiagnostic`/`sanitizeLogText` 对句末 `.`/`-`/省略点/Markdown/反引号/中文紧邻/弯引号/`o'brien@`/`alice!@`/36 与 64 字本地部/40 字域名标签/数字域邮箱整封遮蔽（`[email-redacted]` / `<email>`）并保留外部标点、幂等、零 local/domain 残片、无 `[redacted]@` 半遮，资产/版本号原样可读；`createSanitizedSdkLogger({maxLength:200})` 对 0..260 字前缀误差扫描零残片。`path-redaction-vectors.test.ts` 292 条向量（含 d213-*）bridge/显示/日志/边界全量通过。证据日志在 `artifacts/self-check-204/fix-215a/`（不入 Git）。

#### 派单 207-C
（AG-01..AG-07 根治：SDK 0.22.4 对齐、连接释放/logger、额度重试/日志/并发、事务单飞、遥测通道；未发版，仅推 origin dev）

> 状态：**未发版**。仅推 `origin dev`，不改 `main`、不打 tag、不改版本号（`package.json` 版本保持 `0.8.3`、`paseo-plugin.json` 版本不动）。`runtime/agy-bridge.mjs`（ACP stdout 数据面）与共享母版 `paseo-plugins-repos/scripts/` 均未手改（仅按授权运行 `sync-gates.mjs --apply --repos antigravity-accounts` 同步本仓门禁脚本与共享连接模块）。

- **AG-01 / X-01（SDK/锁/底线与真实宿主漂移）**：根因：`package.json` deps `@getpaseo/client`/devDeps `@getpaseo/plugin`、`package-lock.json` 四包与仓内 `node_modules/@getpaseo/*` 仍为 0.22.3，`paseo-plugin.json requirements.paseo` 仍 `>=0.22.2`，而四机真实宿主/asar 已是 0.22.4，`check-host-compile` 确定性阻断且 OVERVIEW 现时态失真。修法：两处声明精确 `0.22.4`，`npm install` 仅更新 `@getpaseo/{client,plugin,protocol,relay}` 四包至 0.22.4（lock 的 version/resolved/integrity 同步，node_modules 实测四包 0.22.4）；生产依赖仍仅 `@getpaseo/client`+`ws`（测试/构建工具仅在 devDependencies，`npm ls --omit=dev --all` 无泄漏）；manifest 底线抬至 `>=0.22.4`；`sync-gates --apply --repos antigravity-accounts` 同步 `scripts/check-host-compile.mjs`、`scripts/check-docs.mjs`、`server/local-daemon-connection.ts` 等母版；OVERVIEW 现时态改为 0.22.4 并追加本批行为说明。未发布条目按 check-docs 单版本史规则写在本文件顶部 `### Unreleased`（OVERVIEW 不再保留 Unreleased 标题）。新增 `tests/sdk-0224-alignment.test.ts` 2 例先红（dc6cfc 基线副本：pin actual `0.22.3` expected `0.22.4`；manifest actual `>=0.22.2` expected `>=0.22.4`）。
- **AG-02（`PaseoLocalClient.dispose()` 重连退避死锁 + SDK logger 裸输出旁路）**：根因：`dispose()` 先 `await #connecting` 后才 close，而真实 0.22.4 SDK 在 `reconnect:{enabled:true}` 且 daemon 不可达时 `connect()` 永不 reject（只 arm 重连定时器），清理 `Promise.all` 永久挂起；同时真实 `createLeanHostClient` 未传 `logger` 时使用默认 `consoleLogger` 原样 `console.warn/error`。修法：创建 SDK client 后在任何 await 前立即登记 `#client`，`dispose()` 在任何 await 之前同步置 `#disposed`、摘除连接订阅并调用 `client.close()`（立即 reject 在飞 connect/清理重连 timer），`#connectInternal` 在 resolve 后、创建前/connect 返回前后复查 `#disposed`；真实 0.22.4 `createLeanHostClient` 将 `logger` 原样传入 `DaemonClientCore`（`config.logger ?? consoleLogger`），本仓默认注入共享 `createSanitizedSdkLogger()`（来自同步母版，构造函数可注入测试实例），连接成功/重连回到 connected 时 `reset()`；close 幂等隔离、无未处理拒绝。新增 `tests/ag-207c-sdk-client.test.ts` 2 例先红（旧代码 dispose 1500ms 超时未 settle；logger 注入未生效/未 reset）：真实 SDK reconnect backoff 下 dispose 毫秒级 settle + 零残留 Timeout + 无迟到拨号；真实 SDK 校验失败诊断经注入 logger 脱敏（邮箱/Bearer 不落 sink/console）且 12 次仅首条+第 10 条（`throttled: 8 suppressed, total 10`），断开重连恢复后计数清零首条立即再发。
- **AG-03（额度读取无差别 3 次重试/无界确认读/scheduled 截断空转）**：根因：共享读把 `TIMEOUT||BUSY||temporary` 一律在同一次读内按 1.5s/3.5s 重试到 3 次，429/5xx/EMPTY/TIMEOUT 被放大且忽略 Retry-After；无 signal 的确认性 `fetchFreshQuota(45_000)` 最坏约 95s 阻塞 tick；scheduled 只剩约 8.5s 仍发起必被 40s 预算截断的新请求。修法：`server/quota-store.ts` 新增 `classifyQuotaReadRetry`：429/5xx/408/504 TIMEOUT/语义 EMPTY_QUOTA/锁/其他一律 `none`（一次即终态、不锁号、不阻断自动化），仅白名单传输 reset/EOF 与 HTTP 409 BUSY 保留恰好一次 `300..700ms` 带抖动有界重试（`random` 可注入）；`managed-backend.ts` 新增 `parseRetryAfterMs`（delta-seconds/HTTP-date，上限 24h）与 `BackendError.retryAfterMs`，429/503/408/504 读取响应头；`QuotaStore` 该账号 scheduled/active 退避取指数延迟与 Retry-After 最大值；scheduled 轮次新增可行预算门槛（`SCHEDULED_MIN_ATTEMPT_BUDGET_MS=10_000`，`scheduledMinAttemptBudgetMs` 可注入，仅 scheduled），剩余不足不发新请求且立即标 DEADLINE/timeout 不计 readFailure；`index.server.ts` 新增 `FRESH_QUOTA_VERIFY_TIMEOUT_MS=8_000` 与 `createBoundedFreshQuotaFetcher`（显式 AbortController+定时 abort 的 AbortSignal），`fetchFreshQuota: createBoundedFreshQuotaFetcher(quotaStore)`。新增 `tests/ag-207c-quota-retry.test.ts` 4 例先红（429 实际 3 次期望 1；Retry-After 未实现；bounded fetcher 缺失；scheduled 预算不足仍调用 backend）：分类重试计数/延迟与不锁号、Retry-After 解析及两路退避、显式小预算信号真实 abort、scheduled 预算不足跳过+足预算对照。合法同步旧测试：`quota-refresh`、`quota-backoff`、`host-health`、`election`、`election-observability`、`election-budget`、`auto-switch-chain`、`verification-backoff` 的 3 次尝试/临时 500 重试锁定改为新分类契约（改用白名单 reset/BUSY 验证单次有界重试；5xx/429/TIMEOUT/EMPTY 计数与退避断言同步，不变量保留）；`quota-review-rework`/`quota-rework2`/`quota-shared-read` 的压缩预算夹具显式 `scheduledMinAttemptBudgetMs:0` 以继续覆盖预算截断/共享读所有权，同时新增默认门槛测试。
- **AG-04（额度失败逐尝试 warn 噪声）**：根因：`onRead` 按 result 放行、每次内部尝试都 emit，429/5xx 重试可让单次调用刷 3 条 warn 且无去重/心跳/恢复汇总。修法：`QuotaStore` 的 `onRead` 只交付每个共享读的最终结果（成功或最终失败，`attempt` 为最终尝试序号），中间尝试仅留在 `attemptEvents`/`onAttempt` 统计（election `retriedSucceeded` 与 wave fast-fail 不受影响）；新增 `server/quota-read-log.ts` `createQuotaReadLogger`：按 `[masked account hash, source, pass, result, reason, httpStatus]` 稳定键，首条立即 warn，其后每第 10 条或 10 分钟心跳输出并附 `suppressed`/`total`；真实 ok 成功输出恰好一条 info `{event:"recovered",attempts,failures,suppressed,logged}` 并清零该账号计数，普通首试成功静默，重试成功只以一条 info 汇总（attempts=2）；保留 `[antigravity-accounts] quota ` 前缀与 `sanitizeLogText` 漏斗。`index.server.ts` onRead 接 `quotaReadLogger.record(event)`。新增 `tests/ag-207c-quota-read-log.test.ts` 4 例先红（模块缺失/旧 onRead 每尝试直出 warn）：首条/第10条/心跳计数、恢复 info 汇总并只清单账号、内部重试不逐次 warn 的集成回归、静态接线。
- **AG-05（事务入口检查 `#job` 与占槽间隔多个 await 的并发覆盖）**：根因：`startSwitch`/`retryRecovery`/`skipUnverifiedRecovery`/`maybeAutoRecover` 先查 `#job` 再 await 读凭据/读账本/保存，`#job` 直到 `#startJob` 调用 fn 后才赋值，延迟读/保存下 tick 自动恢复可穿过检查启动第二个 job 覆盖 `#job` 或 skip 在运行 job 下结算。修法：`server/transaction.ts` 新增同步单飞 reservation token（`#reserve/#ownsReservation/#releaseReservation`），所有可启动/推进入口在第一个 await 之前同步占 token（`inFlight` 同步为真），失败/校验错误/状态变化在 finally 立即释放，成功后 `#startJob(fn, token)` 原子校验并把 token 交接给 `#job`；`#startJob` 改为 `Promise.resolve().then(fn)` 使 `#job` 先赋值再运行任务体；`skipUnverifiedRecovery` 持有 reservation 直到落定并重验 token/事务身份；`markSessionReloaded` 同纳单飞；`maybeAutoRecover` 在 reservation 冲突时静默让位（不抛错），手动 retry/skip/startSwitch 明确拒绝。新增 `tests/transaction.test.ts` 3 例先红（旧代码 reservation 不可见/并发入口未拒绝）：延迟读+延迟保存下手动 retry 与 tick 自动恢复只进入一个 job 且无第二个 reload；tick 自动恢复期间手动 skip 在首个 await 前被拒绝且不另起凭据读；`startSwitch` 在 `isManagedLaunch` 首个 await 前占槽，并发切换立即被拒。
- **AG-06（`refreshQuota` 多账号串行 await 饿死后序）**：根因：`AccountProvider.#handle refreshQuota` 对 ids 串行 await，慢前序耗尽 20s 总预算导致后序 `budget<=0` 误 stale。修法：改为有界并发 worker pool 上限 5，每账号独立 AbortController/信号预算 `min(perAccountBudgetMs, deadline-now)` 受共同 deadline 裁剪，结果按原 index 写入数组后按原 ids 顺序返回；单账号超时/失败仅置自身 `stale:true` 并保留旧额度，不取消其他账号。新增 `tests/account-provider.test.ts` 2 例先红（旧实现并发 actual 1 expected 5；后序未获独立信号 actual 3 expected 5）：慢头 500ms/快序 100ms 6 账号并发上限 5、后序同波启动不饿死且输出按原顺序；共同 deadline 下独立信号、挂起/失败各自 stale、健康账号仍更新。
- **AG-07（正常成功遥测走 stderr warn）**：根因：`index.server.ts` 对门禁放行的 election 一律 `console.warn`，auto-continue/open-retry 控制事件无论成功失败全 `console.warn`，host-health 退出降级也 warn，正常遥测被宿主标成 stderr 警告源。修法：新增 `server/telemetry-channel.ts`（`electionLogChannel`/`autoContinueLogChannel`/`openRetryLogChannel`/`hostHealthLogChannel`）；`index.server.ts` 新增 `emitPluginLog(channel,line)`，info→`console.info`（stdout）、warn/error→stderr（error 分支再过 `sanitizeLogText(...).slice(0,300)` 保持既有 C2 静态漏斗断言），election 门禁与 `electionLogLine` 字节格式不变；auto-continue 仅 `abort`→warn、`breaker`/`stop breaker`→error、`settle result error`→warn，其余 neutral（inner/backoff/dock/stop max-per-turn/end_turn/completed/recovered）info；open-retry 仅 `failed`→warn，`retry`/`recovered`/`completed` info；host-health enter-degraded warn、exit-degraded info。`runtime/agy-bridge.mjs` 与其 stdout ACP 数据面完全未改。新增 `tests/ag-207c-log-channels.test.ts` 2 例先红（模块缺失/旧接线）：纯分级矩阵 + 静态接线；旧 `tests/election-log-dedup.test.ts` 的 `console.warn(electionLogLine(...))` 断言按新契约升级为经 `emitPluginLog(electionLogChannel(...), electionLogLine(...))` 且不得直接 console.warn，门控/字节格式覆盖零删除。
- **红/绿证据（均不入 Git，位于 `artifacts/self-check-204/fix-207c/`）**：红基线 `ag-red-ag01-sdk-alignment.log`（dc6cfc zip 副本 2/2 红）、`ag-red-ag02-sdk-client-run2.log`（2/2 红；首次 run1 为测试端口夹具自身错误如实保留）、`ag-red-ag03-quota-retry.log`（4/4 红）、`ag-red-ag04-quota-read-log.log`（4/4 红）、`ag-red-ag05-transaction-singleflight.log`（3/3 红）、`ag-red-ag06-refresh-quota-concurrency.log`（2/2 红）、`ag-red-ag07-log-channels.log`（2/2 红）。全绿门禁与最终通过数见下条“207-C 门禁实测”。
- **207-C 门禁实测（2026-12-24，最终代码内容，全部经 `artifacts/self-check-133/suite-lock.mjs ag-207c -- …` 串行锁，证据在 `artifacts/self-check-204/fix-207c/`，不入 Git）**：`npm run typecheck` exit0（`ag-green-ok-typecheck.log`）；`npm run build:check` exit0，`[check-host-compile] PASS host=0.22.4 installedSdk=0.22.4 id=antigravity-accounts … compileMs=10608`，UI contract 8 个客户端可达源文件 U1/U3/U4/U5a clean（`ag-green-ok-build-check.log`）；`node scripts/check-host-compile.mjs --managed-install` exit0，真实执行清单唯一 build `npm ci --omit=dev`（added 11 packages，隔离副本 node v24.24.0），`managed-install: OK ["npm","ci","--omit=dev"]`，`[check-host-compile] PASS host=0.22.4 installedSdk=manifest-build managed-install=manifest-build … compileMs=31610`（`ag-green-ok-host-compile-managed-install.log`）；`node scripts/embed-runtime.mjs --check` exit0 零差异静默（`ag-green-ok-embed-runtime.log`）；`node scripts/check-requirements.mjs` PASS `active=17 retired=0 bindings=181 hybrid=0 manual=0 uiReal=2`（`ag-green-ok-check-requirements.log`）；`node scripts/check-docs.mjs` PASS `pin=0.22.4 version=0.8.3 history=CHANGELOG.md`（`ag-green-ok-check-docs.log`）；`node scripts/check-log-sanitize.mjs` PASS `files=43 sanitizers=6`（`ag-green-ok-check-log-sanitize.log`）；完整 `npm test` exit0：主单测 **1638 tests / 1636 pass / 0 fail / 2 既有平台 skip**（73.2s，含全部 19 条新增 AG 回归），`test:ui-structure` **18/18 pass**，真实浏览器 `verify:ui` **7/7 pass**（`ag-green-ok-npm-test.log`，总计 11:49:52→11:51:25）；`node scripts/sync-gates.mjs --check --repos antigravity-accounts`（在 `paseo-plugins-repos` 根执行）`[sync-gates] antigravity-accounts: PASS` / `check PASSED: 1 repo(s) aligned` exit0（`ag-green-ok-sync-gates.log`）；依赖对齐取证 `npm ls --omit=dev --all` 与四包版本 0.22.4（`ag-green-ok-deps-alignment.log`）。曾因门禁串行脚本相对路径写错产生 `ag-green-*` 失败占位日志（exit1 summary），已原样保留不入 Git，修正后 UTF-8 正式日志统一 `ag-green-ok-*`。

## v0.8.3（2026-12-23）

### 派单 154-C / v0.8.3 测试补丁（进程退出断言对齐桥接有界终止契约，不再以同步断言越过 2s SIGKILL 兜底）

- **根因/契约依据**：v0.8.3 首次正式发版门禁在并发另一完整套件负载下，既有 `tests/open-model-config-retry.test.ts` 场景1失败于 `assert.ok(!pidExists(firstPid), "旧 agy 子进程已退出")`；隔离复跑通过。按 `runtime/agy-bridge.mjs:1069-1084` 核实：`terminateChild` 先关旧子进程 stdin 并立即 `proc.kill()`，最多 `2000ms` 后若 `exitCode/signalCode` 仍为空再无条件 `SIGKILL` 兜底；`close` 回调异步清定时器与旧日志。调用点为 fire-and-forget，契约只保证有界终止，不承诺“新进程就绪时旧进程已从 OS 进程表同步消失”。未发现旧进程可能长期存活；仅测试同步断言比契约更严，生产 runtime 不改。
- **修改**：该测试新增 `PROCESS_EXIT_WAIT_MS = 3_000`（2000ms SIGKILL 兜底 + 1000ms 回收余量）与 `waitForPidExit(pid, message)`：每 25ms 复查 `pidExists`，退出即过，到达硬截止仍存活则 `assert.fail` 报 PID、3000ms 及契约依据。场景1旧子进程（原148行）、场景6c重试子进程（原372行）、场景9b POSIX活跃子进程（原457行）三处同步 `!pidExists` 全部替换为有界 `await waitForPidExit`，无断言删除、无无限放宽；全仓测试检索无其他同类同步进程存活断言。运行时、fake、生成资产均未改。
- **验证与反证**：修改后完整 `tests/open-model-config-retry.test.ts` 经互斥启动器 `suite-lock.mjs antigravity-accounts -- node --test …`：exit0，**15 pass / 1 既有 Windows SIGTERM skip / 0 fail**（60.90s，`evidence-c/green-v083-bounded-exit-open-model-config-retry.log`）。另在 artifacts 隔离副本故意令 `terminateChild` 立即 return、既不关 stdin 也不终止旧子进程并仅在该副本重嵌入，运行同版场景1仍失败：`旧 agy 子进程已退出：PID 35544 在 3000ms 内仍存活（桥接契约：立即终止 + 2000ms SIGKILL 兜底 + 1000ms 回收余量）`（exit1，6572ms，`evidence-c/red-leak-proof-v083-sabotaged-terminate.log`），证明有界等待抓得住真实泄漏。REQ-16 与变更记录同步；v0.8.3 发布继续走互斥启动器。

### 派单 154-C / v0.8.3（公司-笔记本 v0.8.2 安装失败根因：安装期只安装依赖、不在用户机运行生成脚本；兼容 Node v20.19.0）

- **根因**：v0.8.2 的 `paseo-plugin.json` 在 `build` 中把 `["node","scripts/embed-runtime.mjs"]` 作为第二条安装步骤。公司-笔记本系统 Node v20.19.0 执行 `paseo plugin update` 时，该脚本顶层 `import { stripTypeScriptTypes } from "node:module"` 抛出 `SyntaxError: The requested module 'node:module' does not provide an export named 'stripTypeScriptTypes'`，安装失败停在 ec77786。此依赖由 b6daed8（144-A AG04）引入；而生成的 `runtime/private-text-redaction.mjs` 与 `server/runtime-assets.generated.ts` 早已入库，并由 `tests/runtime-assets.test.ts` 的 `--check`/嵌入相等守护，安装期重新生成既多余又让安装受用户机 Node 版本限制。
- **修法**：`paseo-plugin.json` 的 `build` 删除运行时生成步骤，只保留 `[["npm","ci","--omit=dev"]]`；开发期仍用 `npm run generate:runtime` 重新生成并提交产物，`--check` 继续防止入库漂移。不改 `scripts/embed-runtime.mjs`（不加 Node 版本兼容分支）、不改运行时代码或入库生成物、不要求升级用户 Node。
- **新门禁先红后绿**：新增 `tests/install-build-manifest.test.ts`（`154-C/INSTALL-1`），断言清单 `build` 严格只含生产依赖安装步骤，安装期不得执行仓库内脚本/生成步骤。在 v0.8.2 清单上先红（actual 多出 `["node","scripts/embed-runtime.mjs"]`，证据 `artifacts/self-check-133/fix-154/evidence-c/red-baseline-v0.8.3-install-manifest.log`）；改后新测试与现有 `tests/runtime-assets.test.ts` 合并 **4 pass / 0 fail**（`green-v0.8.3-install-manifest-and-runtime-assets.log`）。
- **Node v20.19.0 真机版本实测**：从官方 nodejs.org 下载 `node-v20.19.0-win-x64.zip` 并按官方 `SHASUMS256.txt` 核对 SHA-256 `be72284c…6a4f`，免安装解压只用于本任务子进程（系统 Node 仍 v24.24.0）。在无 `node_modules` 的干净副本按新清单用 Node20 自带 npm 10.8.2 实际执行唯一 build 步骤 `npm ci --omit=dev`：exit0、用时 16.09s，安装 `@getpaseo/client@0.22.3`、`ws@8.23.2`、`zod@4.6.7`，devDependencies 未安装。同 Node20 直接动态加载干净副本 `runtime/private-text-redaction.mjs` 并调用 `redactPrivateText`，合成邮箱/主目录/Bearer/长令牌均被正确遮罩；再真实启动干净副本 `runtime/agy-bridge.mjs`（ACP 模式，测试 fake 子 executor 亦由 Node20 运行）经真实 stdin/stdout 完成 `initialize`（`protocolVersion:1`）→ `session/new`（返回含 `gemini-3-pro` 的 model configOptions）→ `session/prompt`（`stopReason:"end_turn"`），stderr 为空，关闭 stdin 后退出码 0。证据 `node20-build-proof-result.json`、`node20-runtime-proof-result.json`。未发现 bridge 在 Node20 上的兼容问题，未扩大修改。
- **母版建议**：本仓 `scripts/check-host-compile.mjs` 属母版同步文件本轮未改；其 `--managed-install` 目前写死只跑 `npm ci --omit=dev`，未逐条执行清单 `build`，所以没拦住 v0.8.2 安装步骤失败。建议主控统一改母版：`managed-install` 应从清单读取并逐条执行全部 `build` 步骤（失败即红、保留原始输出），再同步各仓。
- **文档与绑定**：REQ-15 新增并绑定 `154-C/INSTALL-1` 与 runtime-assets `--check` 测试；变更记录同步。完整发布门禁与 v0.8.3 回读见 `artifacts/self-check-133/fix-154/report-154-c.md` 第十节。

## v0.8.2（2026-12-23）

### 派单 154-C 补修（open-retry 尝试计数只在实际拉起子进程时递增，独立提交，仅推 dev 不发版）

- **根因**：`runtime/agy-bridge.mjs` 的 `startOpenRetryBackoff` 在退避定时器之前就 `st.attempt += 1`。若退避期间总预算耗尽，定时器醒来 `rem <= 0` 分支直接 `settleOpenRetryFailure(..., "open-retry-budget-exhausted")` 并终止旧子进程，并未调用 `spawnAgyChild()` 拉起新尝试，却按已递增的 `st.attempt` 在 `retry/failed` 事件与错误文案中虚报“已尝试 2 次”（实际只拉起初始 1 个子进程）。
- **修法**：把 `st.attempt += 1` 从退避调度处移到退避定时器内、紧随实际 `spawnAgyChild()` 调用之后；`rem <= 0`、取消、closing/父断开等未拉起新子进程的路径不再增加计数。读取点逐一核对保持语义：初始 `attempt:1`；`openRetryCanRetry` 仍以 `st.attempt <= maxRetries` 判定（`maxRetries=2` 共 3 次实际尝试、`maxRetries=1` 共 2 次）；`openRetryBackoffWaitMs` 仍按 `backoffMs[attempt-1]` 取当前已失败尝试对应的退避档；`startOpenRetryBackoff` 的 `retry` 日志仍记刚失败的实际序号；`recovered`、`settleOpenRetryFailure` 的 `failed` 事件与错误文案均按实际拉起次数；`phase`/`open-retry-event` 结构不变。重试上限、各档退避时长、取消/关闭行为零改动。
- **先红后绿**：`tests/open-model-config-retry.test.ts` 新增场景5c，使用 `tests/helpers/virtual-clock-preload.mjs`（仅 `AGY_TEST_CLOCK_FILE` 生效）驱动真实 bridge/fake 子进程：真实退避 3000ms、虚拟预算 10000ms，初始降级并进入退避后由测试把共享虚拟时钟推进到 `startedAt+budget`；旧代码失败在“未拉起新子进程时文案必须是已尝试 1 次”（实际虚报 2 次），红基线 `artifacts/self-check-133/fix-154/evidence-c/red-baseline-154c-openretry-backoff.log`；修复后 `green-154c-openretry-backoff.log` 通过：fake 子进程计数文件=1、错误文案含“已尝试 1 次”且不含“已尝试 2 次”、`failed={attempt:1,maxAttempts:3,retryable:true,reason:"open-retry-budget-exhausted"}`、`retry` 事件一次 `attempt=1,backoffMs=3000`。同一用例子例 b：`AGY_OPEN_RETRY_MAX=1` 正常拉起第 2 个子进程后耗尽，仍报“已尝试 2 次”、计数=2、`failed.attempt=2,maxAttempts=2`。修复后完整 `tests/open-model-config-retry.test.ts` **15 pass / 1 既有 Windows SIGTERM skip / 0 fail（65.48s）**，既有场景1/5/6/补充全保持绿。
- **嵌入与文档**：`npm run generate:runtime` 重新生成 `server/runtime-assets.generated.ts`（`runtime/private-text-redaction.mjs` 无差异）；`node scripts/embed-runtime.mjs --check`、`node --check runtime/agy-bridge.mjs`、`npm run typecheck` 均 exit 0。REQ-14 新增并绑定场景5c；152-A 前置记录的产品边界标注已由本次独立补修解决。

### 派单 154-C（C-01：唯一“切换成功落定”函数补齐 recovery→ready 三出口的 `lastSwitch`，仅推 dev 不发版）

- **根因（终审只读复现）**：`lastSwitch` 通知原只在普通成功路径 `#reloadAndVerify.settleSuccess()`；`#handleIncompleteReload` 的账号运行时鉴权健康自动隔离、部分恢复重试耗尽自动隔离，以及手动 `skipUnverifiedRecovery()` 三处都直接把账本写成 `phase:"ready"`、释放闸门并触发续跑，却从未调用 `onSwitchSucceeded`。守卫写入器只能保留旧事实，必须等插件重启 `initialize()` 才补写；在运行期新工作台看到的仍是旧编号/空，真实成功的恢复切号不会被识别为一次切换。
- **修法**：`server/transaction.ts` 抽出唯一 `#settleSwitchSuccess`，固定承担“确认事务仍是当前未销毁未结算事务 → `setGate(false)` → 持久化 `ready`（`completedAt=now`）→ 仅在确实保存成功后 `#notifySwitchSucceeded` → `#triggerResumes("all")`”。`settleSuccess`、两处自动隔离出口、手动跳过出口全部改走它，各出口原 `detail`/`outcomes`/续跑范围/返回值保持不变；全文件只有该函数的对象字面量写 `phase:"ready"`。`saveRecovery` 与成功落定统一经 `#saveTxIfCurrent`：在 `StateStore.update` 原子回调内复核未 disposed、当前事务 id 相同且非 `ready/canceled`，再读回 `StateStore.current` 确认生效；保存抛错向上走既有失败恢复，不写事实、不续跑；事务已被替换/已销毁时放弃，不覆盖新事务、不写事实、不续跑。回调抛错/守卫写盘失败仅降级，不得把已成功切号变成失败；重启按事务编号幂等兜底，不刷新 `at`、不重复发送。
- **测试与证据**：新增 `tests/audit-145-ready-settlement.test.ts` 9 例——三个漏写出口各一（复用 `evidence-c` 的轨迹）、同账号恢复不写、ready 保存失败不写且停留在 recovery、事务在落定窗口被替换时原子放弃、`onSwitchSucceeded` 抛错与真实守卫写盘失败仍 ready 并续跑、重启 `initialize` 按 id 幂等不刷新不重发、源码约束唯一 ready 写点。先红后绿：旧代码 9 例中 7 红（3 漏写、FAIL 轨迹错误到达 ready、STALE 旧落定覆盖替换事务、RESTART 首次无事实、READY 匹配到 4 处写），红基线 `artifacts/self-check-133/fix-154/evidence-c/red-baseline-154c-ready-settlement.log`；修复后 `green-154c-ready-settlement.log` 9/9 绿（约 2.4s，exit 0）。另用待发 `session-workbench a1dbfe8` 真实 `createSwitchGuard()` 观察三出口：每出口 `id-changed` 恰 1 次、读取到的新编号唯一、按待发引擎“空闲且 `goal.lastSwitchId !== lastSwitch.id` 才应用”的判定应用次数恰为 1；部分恢复与手动跳过时续跑阶段产生的 `settled` 携带同一编号，不会重复应用。证据 `evidence-c/probe-sw-reader-154c-result.json`（exit 0）。要求/绑定同步更新 REQ-10 第 6 条与变更记录。

### 派单 152-A 前置（SDK 精确对齐 Paseo 0.22.3，仅推 dev 不发版）

- `package.json` 中既有的 `@getpaseo/client`（dependencies）与 `@getpaseo/plugin`（devDependencies）由精确 `0.22.2` 升至精确 `0.22.3`，同步 `package-lock.json`（连带锁定的 `@getpaseo/protocol`、`@getpaseo/relay` 同为 `0.22.3`，其余依赖不动）。`paseo-plugin.json` 的 `requirements.paseo` 保持 `>=0.22.2`：0.22.2→0.22.3 的 plugin/client/protocol/relay 除各自 package.json 外逐字节相同，本仓没有依赖新接口；server 侧差异仅 Claude 模型清单、一处 Claude 报错正则、claude-agent-sdk 版本与 Mistral 用量，不涉及本仓业务代码。`OVERVIEW.md` 现时态 SDK 叙述同步为 `0.22.3`，历史记录保留。未改运行时业务代码、版本号或 `scripts/` 母版。

### 派单 152-A 前置测试去抖动（A4 场景5 预算子例改可控虚拟时钟，仅测试改动）

- **根因（测试依赖真实墙钟/子进程冷启动）**：`tests/open-model-config-retry.test.ts` 场景5 b) 原以真实 `budget=1000ms`、每次 open 延迟 400ms、退避 30ms 驱动真实 bridge/fake 进程，并用 fake 子进程顶层启动后才写入的 `.test-open-attempt-counter` 断言 `attemptCount===2`。bridge 在 `startOpenRetryBackoff` 时即把 `st.attempt` 从 1 加到 2，并在剩余预算耗尽时以该值结算“已尝试 2 次”；而 fake 的计数文件要等新 Node 子进程启动并执行到模块顶层才写入。全套并行/机械盘高负载下两者可在预算边界错位：已记 2 次但计数文件仍为 1。探针 `artifacts/self-check-133/fix-152/logs/a4-probe-isolated.log` 实录隔离时 retry→attempt2 spawn→fake 写计数→预算结算时序，预算判定与测试用子进程计数落盘分属两层。原失败未打印 `failed.reason`，无法唯一区分“第 2 个子进程已拉起但未及写计数即被预算定时器回收”与下述计时边界。
- **产品边界发现（当次未改、待主控裁决；已由 154-C 独立补修，见本文件文首及 REQ-14）**：代码审计发现 `startOpenRetryBackoff` 在退避定时器**之前**就执行 `st.attempt += 1`；若事件循环把该定时器延迟到总预算之后才唤醒，定时器开头 `rem <= 0` 分支会直接 `settleOpenRetryFailure(..., "open-retry-budget-exhausted")` 且**不调用 `spawnAgyChild()`**，但结算/错误文案仍按 `st.attempt=2` 报告“已尝试 2 次”（实际只拉起 1 个子进程）。这是真实时间调度下的尝试计数语义边界/潜在误报，不影响预算不超支与不重复拉起的安全行为；按派单“产品问题先汇报”当次未改生产 `runtime/agy-bridge.mjs` 与嵌入资产，留待主控决定是否另修。本次虚拟时钟用例固定走“attempt2 已拉起并已写计数、响应前预算耗尽”的原断言意图路径，不覆盖也不掩盖该边界。
- **修法（生产 runtime 零改动，断言零放宽）**：新增测试专用 `tests/helpers/virtual-clock-preload.mjs`，仅当 `AGY_TEST_CLOCK_FILE` 存在时经 `NODE_OPTIONS=--import` 预加载把 bridge/fake 的 `Date.now()` 指向测试共享虚拟时钟文件；`tests/runtime-fake-open-retry.mjs` 仅在显式配置 `TEST_ADVANCE_CLOCK_ON_OPEN_ATTEMPT` 时于指定尝试响应前推进该时钟；场景5 b) 以 `virtualStart=2_000_000`、`budget=55_000`（环境钳制上限）运行，attempt1 立即降级 → 退避后 attempt2 启动并写入计数 → fake 收到私有 open 后把虚拟时钟推进到 `startedAt+budget` 再响应降级，bridge 读到剩余预算 0 快失败，不再拉起第 3 次。保留全部原断言（错误码 -32000、包含“已尝试 2 次”、`attemptCount===2`）；真实 30ms 退避与 fake 50ms 响应延迟仅负责驱动进程/定时器次序，预算算术不再受墙钟与启动快慢影响。其他测试未启用虚拟时钟，生产 `runtime/agy-bridge.mjs` 与嵌入资产未改。
- **验证**：`typecheck` PASS（15,990ms）；场景5 定向 PASS（8.565s，`logs/a4-scene5-virtual-clock-run1.log`）；完整 `tests/open-model-config-retry.test.ts` 文件 14 pass / 1 既有 Windows SIGTERM skip / 0 fail（60,543ms，`logs/a4-open-model-config-retry-file.log`）。按主控安排未重跑完整 `npm test`。

### 派单 152-B（R59/R60：WinCred 1312 无桌面会话凭据提示与暂停门控，仅推 dev 不发版）

- **结构化识别**：`server/wincred.ts` 仅在凭据助手返回 `status=unavailable` 且白名单诊断精确为 `credential-helper win32 … win32=1312` 时，抛 `WinCredError.code="SESSION0_UNAVAILABLE"`、`win32Code=1312`，并由 `WinCredService.credentialAccess` 只读给出 `{status:"session0-unavailable",win32Code:1312}`；实际读取成功（含 null 未登录）或其他真实错误自动清空，未登录、普通 UNAVAILABLE、其他 win32 码、噪声 stderr 与写入 `unknown-result` 均不置位。失败负缓存命中保留原结构化 code/win32 与 `fromFailureCache:true`，沿用既有 15/30/60/120/300 秒退避与首条+每第 10 条日志节流，不新增助手拉起或日志刷屏；`WinCredRunner` 注入替身新增可选 `{stdout,stderr}` 返回形状（旧纯字符串替身完全兼容）。
- **快照与自动切号**：`shared/contracts.ts` 新增可选 `credentialAccess`（严格 `session0-unavailable` + `1312`）与独立 `quotaAutomation.status="paused-credentials"`；`index.server.ts` 阻塞时输出结构化字段、暂停自动恢复 `maybeAutoRecover` 并在自动切号评估/`startSwitch(auto:true)` 前显式门控（即使 `activeEmail` 仍有上次成功缓存也不发起），状态优先于 switching/blocked/recommended/watching。恢复可读后由既有 tick 退避到期真实读取成功或手动凭据动作 `force:true` 成功自动清零状态，下一轮自动继续，无需用户操作/重启。
- **手动动作同一原因**：新增 `shared/credential-access.ts`（固定原文唯一权威）与 `server/credential-access.ts`（动作分类/守卫/竞态映射）。`switch`、`retry`、`remove`、`authorize`、`submit-authorization`、`complete-authorization`、`skip-recovery`、`reload-session` 等凭据依赖动作在阻塞时先强制实测：仍 1312 统一抛出“Paseo 正运行在没有桌面的后台会话，Windows 不允许读取登录凭据。请在这台电脑的桌面上退出并重新打开 Paseo。”；已恢复则自动解除并放行；其他错误原样透传。刷新额度、开关自动切号、取消、重试续跑等非凭据动作不被拦截。
- **页面**：`client/view-state.ts` 新增 `credentialAccessNotice`，`client/accounts-screen.tsx` 在桌面与移动共用的顶部显示唯一 `credential-access-notice` 明确提示；自动切号标题由独立状态映射为“已暂停 · 无法读取凭据”（非“监控中”），恢复推送后提示消失并恢复监控态。真实浏览器覆盖 1280×900 桌面与 390×844 移动设置入口，真实点击“添加账号”和“切换账号→确认切换”展示同一原因而非“操作未完成，请刷新状态后重试。”，截图留存 `artifacts/self-check-133/fix-152/ag-browser/`。
- **测试与文档**：新增 `tests/credential-session0.test.ts`（6 例）、`tests/credential-session0-wiring.test.ts`（3 例）、`tests/credential-access-view.test.mjs`（3 例）与 `tests/browser/ui.test.mjs` R59/R60 真实浏览器用例；先红后绿（旧代码服务端/纯函数多项红与旧 UI 无提示超时，证据 `artifacts/self-check-133/fix-152/logs/ag-red-*.log`，不入 Git），修复后定向 12/12 + 浏览器绿；REQ-13 新增并绑定 13 条。未改 `runtime/`、依赖版本或 `scripts/` 母版；Paseo 0.22.3 对齐按主控变更暂缓。

### 派单 149（共享脱敏母版定稿同步 + bridge 运行时重新生成，仅推 dev 不发版）

- 经 `sync-gates --apply --repos antigravity-accounts` 同步 `shared/private-text-redaction.ts`，定稿母版 SHA-256 `58e29410020bb707c3520ad3de4133b705f53e6b9eb8b01a5d458bf0d485d653`；新增导出 `isSensitiveKeyName`、中文凭据标签（密码/口令/密钥/令牌）与 `credential`/`credentials` 敏感词尾规则；只同步共享产物，无本仓业务代码改动。 同步后执行 `npm run generate:runtime` 重新生成 `runtime/private-text-redaction.mjs` 与 `server/runtime-assets.generated.ts`，`node scripts/embed-runtime.mjs --check` 通过；生成体与定稿母版擦除类型后的源码逐字节一致且已嵌入 bridge 资产。AG 日志/显示/bridge/maskEmails 出口沿用共享规则，全量门禁通过。

### 派单 143-A AG01（statusUpdates 订阅不得 async 包装，audit-142-z1 必修，仅推 dev 不发版）

- **根因**：`handleSanitized` 把同步返回 `undefined` 的 `accounts.status` 订阅处理器套进 async `wrapPluginHandler`；真实 0.22.2 宿主 `subscription-handlers.js:79-89` 收到 Promise 后同步发 `result`/ack，微任务解析非清理函数即 `close(subscriptionId)` → `release` abort → `pushLoop` 见 aborted 直接 return，实时快照 0 送达、客户端退回兜底轮询。
- **修复**：`server/rpc-boundary.ts` 新增 `wrapPluginSubscription`（同步原样返回清理函数/undefined，同步抛错经 `sanitizeRpcError` 脱敏）与 `wrapPluginContractHandler`（与宿主同判据 `"event" in contract`：订阅同步、RPC 既有 async 不动）；`index.server.ts` 全部 `server.handle` 注册经 `handleSanitized` 路由，`statusUpdates` 处理器抽为可注入导出的 `createStatusUpdatesHandler`，推流状态机语义不变并显式同步返回幂等清理函数（删订阅者 + 清 keep-alive 定时器），`buildSnapshot` 失败只记节流日志不关闭订阅。
- **测试**：新增 `tests/subscription-boundary-ag01.test.ts` 7 例 + `tests/host-doubles/plugin-subscription-handlers-0222.ts`（逐方法对照解包真实 0.22.2 `subscription-handlers.js` 生命周期，不直接 await 处理器）。先红后绿：旧代码真实模块探针 `result → subscription.closed`、0 快照（`fix-143a/red-baseline-ag-probe.log`），新增测试模块因导出缺失红（`red-baseline-ag-test.log`）；修复后定向 7/7 绿 + 真实模块探针 GREEN（持续 4 帧、释放后 0 帧、清理恰 1 次）。REQ-07 增补验收场景 4 并绑定 7 条，REQ-11 增补验收场景 7；隔离真实 daemon 实测见 `artifacts/self-check-133/fix-143a/report-143a.md`。

### 派单 140-A 补充（统一验收样例 + 双层路径脱敏，仅推 dev 不发版）

- **双层路径脱敏**：`server/error-log.ts` 统一扫描器（与 MFO/RWS/SW 139 横扫及 dsh 同语义，自包含；母版同步文件不改）——引号内整段遮罩、UNC/`\\?\`/file:///盘符正反斜杠/POSIX 绝对路径、无引号跨空格延伸（后续段含分隔符/扩展名/中文才继续，遇普通词/分隔符/URL 协议头/行尾停止）、全角标点硬边界、宁多遮不漏、幂等、先脱敏后截断。`redactHomePath`（日志级）主目录类整段归一 `~`，非主目录绝对路径保留用于排障；新增 `redactAbsolutePaths`/`sanitizeDisplayText`（显示级全路径遮罩，主目录类 `~`、其余 `[路径已隐藏]`）。
- **出口接线**：显示级——`sanitizeRpcError`（RPC 抛错）、`readErrorLogTail` 面板展示行、bridge `redactDiagnostic`（-32042 转译错误）；日志级——console 各出口 `sanitizeLogText`、bridge `sanitizeLogText`（stderr）。`runtime-assets.generated.ts` 经 `npm run generate:runtime` 再生成。功能数据显式保留（正常 URL/MIME/命令/纯中文、账号邮箱展示/agentId）。
- **统一验收**：`tests/fixtures/path-redaction-vectors.json` 20 条合成样例仓内副本 + `tests/path-redaction-vectors.test.ts` 80 例（逐条 mustNotContain/mustContain/幂等 + 长前缀跨 180/200/300/400 截断边界 + bridge 函数 vm 提取真实源码逐样例）。先红后绿：旧实现 46/80 红（`artifacts/self-check-133/fix-140a/red-vectors-ag.log`，不入 Git）→ 80/80 绿 + 全套门禁绿。W1(c) 时序预算用例全套并行首败、隔离复跑绿（负载抖动如实记录）。REQ-11 增补验收场景 6 与 4 条样例绑定。

### 派单 140-A（AG-R1 主目录脱敏漏斗与边界收口，audit-138-z1 立项，仅推 dev 不发版）

- **AG-R1（自有日志漏斗不脱敏主目录路径根治）**：`server/error-log.ts` 新增导出 `redactHomePath`（与本仓已同步母版 `local-daemon-connection.ts` `redactHomePaths` 同构复用，不改母版同步文件）并入 `sanitizeLogText` 漏斗，先脱敏后由调用方限长；`maskEmails` 语义保持不变（notifications 部分掩码、account-provider 审计标识依赖原语义）。全出口横扫：`switch-guard.ts #warn`、`transaction.ts safeJobErrorMessage`、`wincred.ts` 助手重建 warn、`index.server.ts` logAsyncFailure/provider 启动重试/tick/quota-suspect（修复原 slice 先于掩码的顺序缺陷）/legacy cleanup/startup 两处统一升级 `sanitizeLogText`；`readErrorLogTail` 面板展示行零主目录。
- **RPC 注册边界统一收口**：新增 `server/rpc-boundary.ts`（`wrapPluginHandler`/`sanitizeRpcError`/`RPC_BOUNDARY_MARKER`），`index.server.ts` 全部 4 个 RPC（getSnapshot/statusUpdates/resumeQuotaTurns/control）经 `handleSanitized` 包装——resumeQuotaTurns 内 `stateStore.update` 原子写失败原样重抛含主目录 fs 错误，宿主 `describeError` 仅透传 message（0.22.2 app.asar plugin-process.js:19-21/:850 第一手实证）；取消类错误原样透传不得变成普通失败，name/code/固定文案保留，store 内部原始错误不改写；control 既有中文/路径守卫保留，包装幂等。结构性断言锁定新增 RPC 未走包装自动红。
- **bridge 诊断同构 home 规则**：`runtime/agy-bridge.mjs` `redactDiagnostic` 与 `sanitizeLogText` 增自包含零依赖 `redactHomePaths`（先脱敏后限长），`server/runtime-assets.generated.ts` 经 `npm run generate:runtime` 再生成；真实子进程验证软额度提示转译错误（-32042）与顶层 catch stderr 零主目录/用户名且诊断可读。
- **门禁**：新增 `tests/home-redaction-ag-r1.test.ts`（漏斗变体/跨帽残片/error.log 面板/switch-guard 注入/RPC 结构性/store 源证明/bridge 双子进程/sanitizeRpcError 单元/取消透传，10 例）；`error-log-funnel-wiring.test.ts` 与 `unhandled-rejection-wiring.test.ts` 升级锁定更强漏斗（断言强度不降）。先红后绿：旧代码 7/8 红（证据 `artifacts/self-check-133/fix-140a/red-baseline-ag.log`，不入 Git），修复后契约 10/10 + 全套门禁绿。REQ-11 增补验收场景 5 与 11 条绑定。

### 派单 137-A（S1 有界收尾 + S2 挂起防线 + C1 底线抬升，audit-136-z1 §3.1 立项，仅推 dev 不发版）

- **S1（浏览器 E2E 无界收尾根治，SW-01 同类跨仓横扫遗漏）**：`tests/browser/ui.test.mjs` after() 移植 session-workbench SW-01 有界收尾——新增 `tests/browser/teardown.ts` `createBoundedTeardown`（每步 5s 超时帽 + SIGKILL 兜底 + `server.closeAllConnections()` + try/catch 故障隔离，诊断 home 前缀归一 ~ 经 `sanitizeLogText` 限长 200），不吞主失败、不翻退出码；根治负载下浏览器意外退出后 `browser.close()` 永不 settle / keep-alive 连接使 `server.close()` 回调永不触发导致 verify:ui worker 永久挂起（134-C 首跑约 19 分钟挂起的仓侧可修复机制之一）。
- **S2（测试挂起使能因素根治）**：新增 `tests/bounded-wait.ts` `waitForCondition`（条件成立即 resolve；永不成立在自身界内 reject 且 interval 完成/超时必清），替换 `tests/quota-review-rework.test.ts` 两处无界 `setInterval` joiner 等待——旧代码用例被自身超时中止后 interval 残留使 worker 在所有用例结束后仍不退出；`package.json` test 补 `--test-timeout=120000`（卡死用例快失败而非无限挂起，按单测最慢基线留足余量、高负载不误杀正常测试，用例显式 `{timeout}` 保留自身值）。
- **C1（底线抬升）**：`requirements.paseo` `>=0.22.0` → `>=0.22.2`（母版 137-M REQUIRED_PASEO 对齐，`sync-gates --apply` 同步门禁脚本与共享 `local-daemon-connection.ts`）。
- **门禁**：新增 `tests/teardown-bounded.test.ts`（S1-U1/U1b/U2/U3/U4 + W1 wiring）与 `tests/bounded-wait.test.ts`（S2-U1/U2/U3 + W1 wiring）；先红后绿（旧代码 S2-W1 红 + S1 import 红 + 覆盖探针 6 项红 + 残留句柄实证红 + 无界收尾 watchdog 挂起实证，证据 `artifacts/self-check-133/fix-137a/red-baseline-ag.log`，不入 Git），修复后全门禁绿 + verify:ui 5/5；REQ-12 新增并绑定；quota-review-rework B1 既有断言零削弱。

### 派单 134-C（AG-01 必修 + AG-02 建议，audit-133-g1 立项，仅推 dev 不发版）

- **AG-01（凭据读取持续失败有界退避与日志节流根治）**：`server/wincred.ts` `readEmail` 增加失败负缓存与有界指数退避（默认 `[15_000, 30_000, 60_000, 120_000, 300_000]`，构造参数 `readFailureBackoffMs` 可注入供确定性单测）——退避窗内 `!force` 读取不拉起凭据助手，直接抛带只读 `fromFailureCache: true` 标记的 `WinCredError` 缓存错误（保留原错误类型与 `code`）；`force: true` 始终穿透实测；任一次成功或 `invalidateCache()` 立即清零退避。根治公司-笔记本 Session 0（WinCred win32=1312 持续 UNAVAILABLE）每 30s tick 无谓拉起 credential-helper 并刷同质 error、约 4.2h 冲爆宿主 500 行日志缓冲的可观测性摧毁缺陷。`index.server.ts` 新增 `createTickReadEmailReader` 节流门并接线 `runTick`：退避缓存命中静默沿用 `activeEmail`，实际探测失败仅首条与每第 10 条输出脱敏 `console.error`（附累计失败次数），恢复时输出 1 条脱敏 `console.info` 并归零计数。`server/switch-guard.ts` `#warn` 同型首条+每第 10 条节流，`#writeAtomic` 成功后清零并记 1 条恢复提示。
- **AG-02（紧计时夹具余量）**：`tests/open-model-config-retry.test.ts` 加速 initialize 超时用例注入 `AGY_OPEN_RETRY_INIT_TIMEOUT_MS` `500`→`2000`（生产默认 10s 不变；第 2 次挂起永不响应仍稳定触发 `initialize-timeout`，第 3 次恢复在全套件并行负载下获得充足余量，消除间歇假红）。
- **门禁**：新增 `tests/wincred-backoff.test.ts`（B1 有界退避/force 穿透/成功与 invalidateCache 重置 + W3 写失败节流）与 `tests/tick-read-email-throttle.test.ts`（B2 行为级 25 tick 节流/恢复/再败 + 接线锁定）；先红后绿（旧代码 5 红，证据 `artifacts/self-check-133/fix-134c-ag-dsh-sw/red-baseline.log`，不入 Git），修复后连续 3 次完整 `npm test` 0 失败。REQ-11 新增并绑定；既有 wincred/r37/C2 脱敏漏斗断言零削弱。

## v0.8.1（2026-12-21）

### 派单 120-B（AG-01～AG-06、G1-MASTER-04 与 SDK 0.22.2 对齐，仅推 dev 不发版）

- **AG-01（`switch-guard` 协同根治）**：`SwitchGuardWriter.update()` 仅在真实活动态（`active || gateBlocked || quotaWaiting`）下允许 30s 周期心跳重写 `updatedAt`，非活动态相同内容仅落盘一次使下游 90s TTL 真正生效；`deriveSwitchGuardState` 新增 `suppressIdlePendingResumes`，`index.server.ts` 在 `autoSwitchEnabled === false`、`current-state-unverified` 与自动切号退避期三条非活动路径抑制误导性的 `pendingResumeAgentIds`。
- **AG-02（SDK `0.22.2` 对齐）**：`@getpaseo/client` 与 `@getpaseo/plugin` 精确升至 `0.22.2` 并同步 `package-lock.json`；`requirements.paseo` 保持 `>=0.22.0`。
- **AG-03（文档现时态清理）**：彻底移除 `OVERVIEW.md` 残留的 `### Unreleased` 段，收敛 R34/R37、109-B F2/F4、并发 5 选主、慢失败快失败、`requirements.paseo >=0.22.0` 与 SDK `0.22.2` 现时态契约。
- **AG-04（`cage` 主动轮询慢失败专项）**：普通完成回合/常规主动轮询遵循 `respectReadBackoff: true`（仅确诊 `quota-error` / 快速未确认 `quota-notice` / 显式 bypass 绕过）；`runTick` 主动轮询经 `runBoundedActivePoll` 注入 18s 有界 `AbortSignal`；长轮询返回后在 `evaluateAutoSwitch` 前刷新 `sessionsCache`。
- **AG-05（`cage` 刷新风暴与选举快失败专项）**：`refreshAll("scheduled")` 中已被 `#bumpScheduledBackoff` 推入退避的账号不再入 `retryQueue`，同波次 ≥3 个不同账号 500 触发波次级快失败降重试；`sampleCandidatesForElection` 对处于 `readFailures` 退避窗且存在可用缓存的候选施加 3s 短等待上限，健康第一梯队候选就绪后施加 8s 有界收尾宽限。
- **AG-06（只读端点取消传播）**：`AccountProviderOptions.refreshQuotaShared` 增加可选 `signal?: AbortSignal`，`refreshQuota` 超时立即中止 waiter。
- **G1-MASTER-04（母版同步清理）**：同步母版 `server/local-daemon-connection.ts` 与门禁模板，清理 `server/paseo-client.ts` 与 `tests/paseo-client-ipc.test.ts` 中 `readLocalCredentialText` / `readLocalCredentialSafe` / `legacyLocalCredential` / `local-credential` / `sockPath` 残留。

## v0.8.0（2026-12-21）

### 派单 107-C（R37）：切号期间禁止目标续跑打扰切号与落定后按需续跑（仅推 dev 不发版）

- **跨插件切号守卫（权威侧）**：新增 `server/switch-guard.ts`——`SwitchGuardFile` 契约（version 1，仅相位/闸门/放行名单/待续跑名单等协调状态，零邮箱零令牌零凭据）、`deriveSwitchGuardState` 纯函数（真实切号事务/关闸/在飞 job/续跑轮/已确认待续跑才约束；选举 wait 全耗尽与未确认 quota-notice 闲置不卡死目标模式）、`SwitchGuardWriter`（tmp+renameAtomic 原子写 0o600、序列化队列保序、相同内容心跳节流 30s、状态变更立即落盘、写盘失败降级脱敏 warn 绝不崩主流程、dispose 写回 idle 释放态防重载锁死下游）。
- **状态机接线**：`server/transaction.ts` 新增 `isResuming`/`pendingResumeAgentIds` getter（confirmed 且非 needs-user-check，去重排序）；#startJob 与 processResumes 起落、reconcileQuotaNotices 确认补 onChanged 刷新；`server/runtime-broker.ts` 新增 `allowedAgentIds()` 只读面；`index.server.ts` 在 setGate（含放行名单变化）、每次账本/事务变更与 runTick 心跳原子刷新守卫文件，cleanup 纳入 dispose。
- **纵深防御（合成续跑过滤）**：`#recordBlockedPrompt` 经时间线权威 originalMessageId 识别 `session-workbench:goal-continue:` / `session-workbench:goal-relay:` 合成消息——跳过登记、ack spool、记一条仅含 agentId/blockedId 的脱敏日志，杜绝切号完成后被盲目原样补发；人工消息与 goal-set/goal-update/goal-pause/goal-exit/goal-complete-exit 通知完整保留照常补发；时间线无法认定来源时保守照常登记。
- **门禁**：新增 `tests/r37-switch-guard.test.ts`（10 条：原子写契约/序列化节流/失败降级/dispose 释放/相位判定表/getter 口径/全切号相位采样/recovery 放行/合成过滤与保留/真实 spool 端到端），先红后绿（模块缺失红 + 旧代码盲目登记合成续跑行为红探针，证据 `artifacts/wave5/r37-switch-goal/red-baseline.txt`，不入 Git）；REQ-10 新增并绑定，R34（REQ-09）行为零回归。目标引擎侧暂缓与落定按需续跑见 session-workbench REQ-23（同派单）。

### 派单 109-B（F2 必修 + F4 建议根治，仅推 dev 不发版）：合成续跑文本兜底判别 + 全耗尽 wait 诚实展示 quotaWaiting

- **F2（必修，audit-108b 立项）**：`server/transaction.ts` 新增确定性纯函数 `isSyntheticGoalResumeText`（去前导空白/BOM 后严格匹配 session-workbench 续跑/接力消息双行精确前缀），`#recordBlockedPrompt` 改为 messageId 前缀主判别 + 文本特征兜底双判别——时间线未落定/读取失败/无未消费匹配（originalMessageId undefined）的真实最坏时序下，合成续跑仍 ack+skip 零入队，根治切号落定后盲目原样补发与目标引擎按需续跑重复/竞态；日志仅含 agentId/blockedId/matchedBy（messageId|text），绝不打文本或邮箱。人工消息（含口头引用续跑前缀的提问）与 goal-set/update/pause/exit/complete-exit 五类权威通知绝不误伤。跨插件契约由 session-workbench `tests/goal/prompt.test.ts` 109-B 契约锁死断言锁定（改文案必须同步对侧正则）。新增 3 条最坏时序对抗 + 1 条防误伤回归，先红后绿（旧代码 B3a/b/c 漏入队红）。
- **F4（建议，audit-108b 立项）**：`server/switch-guard.ts` SwitchGuardFile/State/StateInput 新增可选布尔 `quotaWaiting`（保持 version 1 向后兼容，零凭据零邮箱）；`deriveSwitchGuardState` 仅「全耗尽 wait + 闸门开 + confirmed 待续跑」为 true（任何真实切号/关闸/恢复/续跑进行中自动 false）；`SwitchGuardWriter.update` 去重签名纳入 quotaWaiting（翻转立即落盘），dispose 写 false。`index.server.ts` refreshSwitchGuard 传入 `lastDecision.action==="wait" && pressure==="exhausted"`，clearDecision 与 lastDecision 更新处零延迟刷新（runTick finally 兜底保留）。根治全账号耗尽 wait 期间 30s 心跳 < 90s resume-only TTL 导致目标面板永久假黄「接力中」——读侧（session-workbench）据此诚实写 stalled/quota_wait「所有账号额度已用尽，等待账号额度恢复后自动续跑」，账号恢复落定后按需自动续跑零重复。新增 S4/G5 写侧回归；G1/G4/S1 既有 deepEqual 按新字段契约同步（断言语义零削弱）。
- **门禁**：先红后绿证据 `artifacts/wave6/fix-109b/red-baseline.txt`（不入 Git）；REQ-10 增补验收场景 3/5 与 6 条绑定。R34（REQ-09）与 R37 既有行为零回归。

## v0.7.20（2026-12-20）

### 派单 100-C（R31）：AG-1 选举预取并发 5 + AG-2 桥接顶层 stderr 脱敏根治 + L-5 底线 >=0.22.0（仅推 dev 不发版）

- **AG-1（audit-98-g2 高价值优化）**：`ELECTION_CONCURRENCY` 2→5——慢时段单账号上游读 6–8s 时 5 候选一波完成（单轮 ≈ 最慢单账号时延，降幅约 60–65%），耗尽硬切关键路径与预取新鲜度同步受益；250ms stagger、35s 总预算、单飞共享读、缓存回退与取消语义零改动。新增波次回归（先红后绿：旧并发 2 三波 offsets 0/258/1014/1262/2021ms、总耗时 ~3000ms 红 → 并发 5 单波 ~2000ms 绿）。
- **AG-2（新门禁 G1-12 检出的真实未脱敏出口）**：`runtime/agy-bridge.mjs` 顶层 catch 的 `process.stderr.write` 接入自包含零三方依赖 `sanitizeLogText`（邮箱/Bearer/Google ya29./1// 令牌/URL 凭据/密钥键值/≥32 位长秘密串先脱敏再限长 200）；真实进程级注入回归先红后绿（修复前 stderr 明文邮箱/Bearer/密钥红 → 修复后全脱敏且保留可行动诊断绿）；全文件横扫确认无其他裸错误出口；`server/runtime-assets.generated.ts` 经 `npm run generate:runtime` 同步再生成并通过 `embed --check`。
- **L-5（SELF-CHECK 兼容三分法·旧宿主底线抬升）**：`requirements.paseo` `>=0.21.5` → `>=0.22.0`（四机统一 0.22.1；本仓生产代码无 <0.22.0 降级分支，横扫确认），OVERVIEW 现时态底线同步；旧持久化数据兼容零改动。
- **G1-14 母版同步**：`server/local-daemon-connection.ts` `redactAndCapLog` 严格限长（截断标记计入 maxLen）经 `sync-gates.mjs --apply` 同步；G1-11/G1-12 门禁模板（release 强制 --managed-install、check-log-sanitize 覆盖 process.write）同批同步。
- **门禁**：先红后绿证据与全门禁、verify:ui 5 连跑记录见 `artifacts/optimize-check-97/fix-100c-sw-ag-dsh/`（不入 Git）。
- **派单 104-Rel-B 续做（Windows 原子 rename 瞬时锁根治 + 测试置备同源复用）**：`server/runtime-paths.ts` 新增共享原语 `renameAtomic`——仅 win32 对 EPERM/EACCES/EBUSY 按 [25,50,100,200,400]ms 有界退避重试（共 6 次尝试、总等待 ≤775ms），非锁错误与非 win32 立即抛出/单次调用，达上限原样重抛原始错误对象；server/ 下全部 6 处 `await rename(...)` 统一改调（stageRuntimeFile、wincred 助手重建、bootstrap-tools atomicWriteFile 与可执行文件替换、state #writeAtomic、blocked-prompts spool），根治同一区域二次复发的 v0.7.19 EBUSY / 本轮 prepare EPERM（Defender/NTFS 瞬时文件锁）。测试置备同源复用：`tests/wincred.test.ts` 新增局部 `replaceFileAtomic`（同目录 tmp + renameAtomic + finally 清理），4 处直接覆写 exe 的置备语句统一改调，既有断言零削弱；新增确定性单测 `tests/runtime-paths.test.ts` 先红后绿（红基线落盘不入 Git），wincred.test.ts 10 连跑 10/10 零失败，全套门禁 PASS。

## v0.7.19（2026-12-20）

### 派单 82-A：移动端设置页 L1 白屏根治 + 真实浏览器 UI 交互 E2E（G1）

- **L1 根治（移动端设置页白屏）**：移动端 `addSettingsScreen` 此前复用全屏 `AccountsScreen`（根节点恒为 `ScrollView flex:1`）。Paseo 0.22.1 设置详情 PageLayout 的 `contentContainerStyle` 仅含 `paddingBottom`（无 `flexGrow`）、内容 View 自动高度——Yoga 下 `flexBasis:0` 的子节点塌陷为 0px，设置页正文整片白屏（命令中心移动端 `openSettings` 同路径受影响）。现将设置入口与桌面全屏路由解耦：新增 `AccountsSettingsScreen` 渲染自动高度普通 View（宿主 PageLayout 负责滚动，与 `archived-session-cleanup/client/cleanup-screen.tsx` 舰队契约同型），桌面 `addScreen` 保留自身有界 ScrollView；两入口共享同一 `HostAccounts` 内容组件与状态逻辑，零重复。
- **真实 UI E2E（`tests/browser`，先红后绿）**：新增真实无头浏览器 DOM 渲染 + 真实点击 E2E（`playwright-core`，系统 Microsoft Edge 无头回退，`CA_BROWSER_CHANNEL` 可覆盖）。忠实 0.22.1 PageLayout 壳体（ScrollView flex:1 + contentContainer 仅 paddingBottom + 自动高度内容 View + Yoga flex:1/flexBasis:0 塌陷不变式断言）内渲染移动端设置入口：修复前红（根 flexGrow:1/flexBasis:0% 且嵌套 ScrollView），修复后绿（根高度>0、双英雄卡像素可见、宿主滚动触底）。另覆盖：桌面底栏行有池/空池/缓存三态真实点击进账号屏（A1）；刷新额度 RPC、剩余优先/最早重置排序仅按周额度（A2）；切号确认 Modal 取消零 RPC、确认走 control 并更新生效账号（A2）；离线/缓存降级横幅与离线徽标像素可见、缓存额度不缺失（REQ-07）。RPC/订阅替身经真实 zod 契约校验输入输出。
- **测试契约修正（非削弱）**：结构测试与 sidebar-entry 测试中 `settings.Component === AccountsScreen` 旧断言锁定的正是 L1 缺陷设计，按派单 82-A 契约修正为断言自动高度设置组件；新增「设置入口 0 ScrollView / 全屏路由保留 flex:1 ScrollView」结构契约测试。既有行为断言全部保留。
- **零运行时依赖污染**：仅 devDependencies 新增 `playwright-core` + `react-dom`（安装设 `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`）；`dependencies` 零改动；`verify:ui` 串入 `npm test`。
- **门禁（公司-pc Windows，宿主 0.22.1）**：L1 红基线→全绿；typecheck 零错误；npm test 554 tests（552 pass / 2 平台跳过 / 0 fail）+ ui-structure 18/18 + verify:ui 5/5；verify:ui 5 连跑 0 失败；build:check 与 `check-host-compile --managed-install`（真实 0.22.1 宿主编译器 + npm ci --omit=dev）PASS；embed-runtime --check / check-requirements / check-docs / check-log-sanitize PASS；client DOM 静态检查 0 命中。wincred 一例首轮 EBUSY 为瞬时 Windows 文件锁，复跑与全套复跑均通过（与本次改动无关）。
- **未验证真机项（device-only，待用户确认）**：iOS/Android 真机 Settings → Antigravity 账号页走查（M1）——移动原生设置路由/安全区/原生 ScrollView 行为需真机宿主，电脑端以忠实壳体 + 布局不变式覆盖。

## v0.7.18（2026-12-20）

- 对齐 Paseo SDK `0.22.1`（`@getpaseo/plugin` devDep 与 `@getpaseo/client` runtime dep 精确 pin），并移除 `0.22.0` 时期临时兼容依赖 `zod-aot`：上游 `0.22.1`（#14061）已在 `ws-outbound.aot.d.ts` 内联 `CompiledSchema` 本地接口，宿主编译器类型扫描不再需要该依赖（派单 76-B）。

## v0.7.17（2026-12-20）

### R2 复查根治：quota-stop 登记持久 spool + 辅助端点启动有界重试（派单 65-C，R2-G3-01 / R2-G3-02）

- **R2-G3-01（quota-stop 登记写盘失败不再丢失）**：选举/额度错误回合的 quota-stop 登记（宿主 `agent.turn.after` 钩子与桥接 `quota-stop` 事件两条路径）在 state.json 写盘失败（损坏/磁盘满/Windows rename EPERM）时，进入与闸门消息**同型复用**的持久 spool（`server/blocked-prompts.ts` 同一 `blocked-prompts` 目录、同一 tmp+rename 原子写、同一「登记成功后才 ack」语义，仅记录形状与 `qstop-` 文件前缀不同，两类读取器互不消费对方文件）；账本恢复后由 `ingestQuotaStopSpool` 在启动与每次 tick 自动重放，sentKeys/回合判重与 notice→error 升级共用同一登记 mutator，重放恰好一次、崩溃任何点不丢不重。未接 spool 的独立/测试用法保留历史拒绝行为。新增 `tests/quota-stop-spool.test.ts`（真实 StateStore 失败路径 + 真实文件 spool，9 例）。
- **R2-G3-02（辅助端点启动失败纳入有界重试）**：`accountProvider.start()` 失败不再吞错后永不重试——独立阶段标志 + 下次重试时间（`ProviderStartRetryState`），tick 按与 launch-init 相同的有界退避权威（`launchInitRetryDelayMs`，10s 起、60s 封顶）自动补启动；保持「辅助端点失败不降级 launch 管理」语义（绝不设 hostProblem、绝不抛出），成功后清重试态且阶段标志保证不重复 start()。新增 `tests/provider-start-retry.test.ts`（行为级 7 例，含接线结构断言）。
- **文档同步**：OVERVIEW 增补两段现时态行为说明；REQUIREMENTS 新增 REQ-08（quota-stop 持久登记）、修订 REQ-05 验收口径（provider 启动失败属瞬时可重试）并绑定新测试。
- 既有测试与门禁全部保留，未削弱；`runtime/` 未改动（桥接 spool 写入形状未变，仅服务端新增同目录读取/写入）。
- **C2 同类收敛（收尾提交）**：全仓错误文本 console 输出统一经本仓脱敏漏斗（maskEmails + 300 字限长）——index.server.ts 启动 readEmail/syncAccounts 失败、tick readEmail 失败、legacy cleanup pending 警告与 wincred.ts 助手重建警告共 5 处 raw 错误文本收敛；结构化运行日志（选举/额度/续跑/open-retry/审计）本就不含账号明文或已按构造脱敏，保持不变；共享母版 local-daemon-connection.ts 自带 redactAndCapLog 漏斗且须舰队同步，不在本仓单边改动。新增 `tests/error-log-funnel-wiring.test.ts` 结构断言 5 例锁定漏斗接线。
- **历史条目补齐（收尾提交）**：依据 git log/tag 实际改动忠实补写缺失的 v0.7.11、v0.7.12 条目（见下）。

## v0.7.16（2026-12-20）

### R1 复查根治：unhandledRejection 全量根除 + 续跑串行化 + hostProblem 分级重试 + Windows 令牌 ACL 收紧（派单 51-C/53，R1 G3-01/02/04/05/06）

- **G3-01（必修）**：选举审计与切号事务的 state 写盘失败不再经 `void runTick()`/`void #startJob()` 逃逸为 unhandledRejection 崩溃插件 worker——全部 fire-and-forget 入口带脱敏 catch（maskEmails+300 字限长漏斗）；审计写盘 try/catch 降级为一条脱敏 warn 并保留内存决策；`#startJob` 统一兜底落 recovery，recovery 写盘再失败保留内存恢复态（`#recoveryOverride`）；`onQuotaStop` 静默吞错改脱敏 warn。
- **G3-02**：`processResumes` 入口 if→while 循环复查，多等待者同轮恢复严格单 run 串行，补并发等待者回归（慢 recheck 替身、恰好一次派发）。
- **G3-04**：hostProblem 区分永久（不支持平台，停 tick 空转与 wakeTick）与瞬时（初始化失败，tick 按 5s→60s 有界退避重试）；阶段标志保证 broker/provider 不重复启动，重试只补失败部分。
- **G3-05**：Windows 令牌发现文件（account-provider.json/runtime-endpoint.json）写后尽力经系统 icacls 先授予当前用户完全控制再移除继承（显式参数数组、无 shell 拼接），失败仅一条脱敏 warn 回退继承 ACL；OVERVIEW 增补 PASEO_HOME 须用户私有目录约束。
- **G3-06**：bridge-launch .cmd shim 测试非 ASCII tmpdir 优先 ASCII 回退（SystemRoot\Temp），无回退时显式 skip 注明原因。
- **门禁同步（派单 53）**：新增 `scripts/check-requirements.mjs` 需求门禁并接入 release；check-host-compile 采用精确 ASAR pickle 读取；共享 `server/local-daemon-connection.ts` 同步脱敏限长日志（redactAndCapLog）。
- **需求档案**：首次建立 REQUIREMENTS.md（7 条 REQ，requirements-spec 规范）。
- **门禁（公司-pc Windows，宿主 0.22.0）**：typecheck 零错误；主套件 533 tests/531 pass/0 fail/2 平台跳过 + ui-structure 16/16；build:check/managed-install/check-requirements/client-register web+ios 全 PASS（派单 64-G3 复核实测）。
- **版本理由**：纯缺陷修复与健壮性加固，无新增用户可感知功能，升 patch；`requirements.paseo` 保持 `>=0.21.5`。

## v0.7.15（2026-12-19）

### Paseo 0.22.0 适配 + agy 1.6.x 额度文案识别 + zod-aot 托管安装修复（R13，派单 34/36）

- **SDK 0.22.0 对齐**：`@getpaseo/plugin`（devDep）与 `@getpaseo/client`（dep）0.21.6→0.22.0。`server/paseo-client.ts` 唯一拨号边界由被上游删除的逐尝试 `localCredential`（async 函数）迁移到 0.22.0 的静态 `legacyLocalCredential`（字符串）：按初始 track 一次性决定——owner IPC 预准入保持无 token，TCP-only（0.21.6 混合窗口）读一次文件 token；逐尝试 endpoint 重解析（Windows 重启换随机管）不变。hello `auth.kind="localCredential"` 线上格式与 0.21.x 一致，IPC 场景 A/B/C/C2/D 断言不变，新增 C3 覆盖 TCP-only 带 token、C 改为 0.22.0 tokenless 回退契约。
- **agy 1.6.x 额度/credits 文案识别**（`runtime/agy-bridge.mjs`，文案取自公司-pc 已安装 agy **1.6.1** 二进制，`agy --version`=1.6.1，非猜测）：
  - NOTICE_RE / isQuotaError 新增**带范围名的软额度变体** `You've reached your %s quota limit. Resets %s.`（二进制 @102094462/@102482983，%s=模型/范围名，有界通配容纳）与 **credits 硬停** `Your AI credits balance is too low to continue.`（@102512250，changelog 1.2.15 证实为回合级即时消息）、`Your organization is out of prepaid AI credits…`（@103263493）。末行/前置空行/代码围栏/end_turn 守卫原样保留。
  - 生成重试耗尽两行特征、OAuth 成功行、`Silent sign-in failed` 鉴权证据经核实 **1.6.1 未变**，自动续跑与切号匹配无需改文案（补回归说明）。
  - TUI 恢复菜单标签（`Quota limit reached`/`Out of AI credits`/`Upgrade to keep going`）经二进制上下文证明为**交互专用、不到达 ACP 路径**，刻意不加入匹配以免误报（修正 32B §6 的担忧）。
- **zod-aot 运行时依赖（托管安装修复，舰队统一决策）**：0.22.0 `@getpaseo/protocol` 的 `ws-outbound.aot.d.ts` 新增 `import type … from "zod-aot"`，而 zod-aot 仅是上游 devDep；manifest build 为 `npm ci --omit=dev`，托管安装不装 devDep → 宿主编译器类型扫描硬失败。按主控决策把 **zod-aot 移入 `dependencies` 精确 pin 公共源 `0.21.9`**（导出 CompiledSchema、无 install 脚本、registry 全主机可达；不用 GitHub tarball、不放 devDep）。zod-aot 为纯类型依赖，**不进 bundle**（托管模拟实测 0 处运行时 import/require，仅 2 处注释）。
- **托管安装门禁同步**：`scripts/check-host-compile.mjs` 经 sync-gates 同步舰队模板，新增 `--managed-install`（复制插件树→`npm ci --omit=dev`→真实宿主编译器编译该树），捕获 dev 树掩盖的 dev-only 类型依赖。
- **0.22.0 内置子代理化交互核实（无需改动）**：antigravity provider subagent（subsession）以父 agent children 存储、走 `provider_subagent` 事件，**不触发 `agent.turn.after`**（仅父 agent 发射）；bridge/quota-stop/settleTurnOutcome 均作用于父 agent。真机 subsession 回归仍建议。
- **测试**：`tests/bridge-reload.test.ts` 加 1.6.x 范围/credits notice 与错误帧正例 + 围栏/尾随文本守卫；`tests/auto-continue.test.ts` G2 加范围 notice/credits 额度优先用例；`tests/paseo-client-ipc.test.ts` 场景 C/C3 与 forward-contract 更新。既有测试与门禁全部保留，未削弱。
- **门禁（公司-pc Windows，宿主 0.22.0）**：`typecheck` 零错误；`npm test` 主套件 515 通过/0 失败/2 平台跳过 + ui-structure 16/16；`build:check` check-host-compile PASS host=0.22.0 installedSdk=0.22.0；`paseo-upgrade-check --repos antigravity-accounts` RESULT: PASS（含 managed-install PASS）；`release-selftest` 全过。
- **版本理由**：本版为 agy 1.6.x 与 Paseo 0.22.0 的**兼容适配**（额度文案识别、SDK 静态凭据迁移、zod-aot 托管安装修复），无新增用户可感知功能；`requirements.paseo` 保持 `>=0.21.5`、未用 0.22.0-only 宿主 API、向后兼容 0.21.5+，**未提高最低宿主版本** → 升 **patch**。`server/runtime-assets.generated.ts` 经 `npm run generate:runtime` 同步再生成。

## v0.7.14（2026-12-19）

### 共享本机守护进程连接模块 + account-provider 审计日志分级（R10 第一组修复，派单 27A/29A）

- **共享连接模块**：接入舰队统一的 `server/local-daemon-connection.ts`（由 `scripts/templates/local-daemon-connection.ts` 经 sync-gates 同步，5 个连接插件逐字节一致，仅依赖 `node:` 内置模块）。地址解析（owner IPC → `pid.listen` → `config daemon.listen` → `127.0.0.1:6767`，多监听逗号拆分、通配映射、本地性过滤）、就绪/无地址错误分类、统一就绪重试与凭据读取集中到该模块；`server/paseo-client.ts` 的 `selectLoopbackDaemonAddress`/`resolvePaseoHome`/`normalizeLocalIpcEndpoint`/`readLocalCredentialSafe`/`resolveLocalDaemonEndpoint` 改为委托。保留 antigravity「只认字面回环、不映射通配」的旧契约（`mapWildcards:false`）与连接类 `PaseoLocalClient`/`#resolveAttempt`/IPC 拨号的源码文本门禁；凭据单函数注释标明 0.21.7 `legacyLocalCredential` 迁移点（本次不改 SDK pin、不迁移）。
- **审计日志分级（缺陷修复）**：`server/account-provider.ts` 默认审计 sink 由 `console.warn` 改为 `console.log`（stdout），仅失败用 `console.warn`（stderr）；`#audit` 按 `result==="ok"` 分流。消除健康采集器把正常 `result=ok` 审计行计为错误的误报。注入单一 `log` sink 的调用方（测试/结构化采集）仍同时收到两类行，除非另注入 `warn`。
- **测试**：新增 `tests/local-daemon-connection.test.ts`（多监听/null 就绪/非回环拒绝/owner 优先/字面回环契约）；`tests/account-provider.test.ts` 追加「ok→stdout sink、失败→warn sink」分级用例。既有测试与门禁全部保留，未削弱。
- **版本理由**：纯缺陷修复与内部重构（连接模块统一、日志定级），无新增用户可感知功能，升 patch。`requirements.paseo` 保持 `>=0.21.5`，SDK pin 不变。

## v0.7.13（2026-12-17）

### 切号误排除健康账号根治：凭据存储契约对齐 agy + 失败归因阶梯 + 残血兜底约束

- **事故与根因**（主控在 cage 实测确认，2026-12-17 04:45–04:51 PST）：cage 的 gnome-keyring 无 default 集合（`ReadAlias("default")` 返回 `/`，仅内存临时 session 集合）。插件 `linux-cred-helper.py` 退到 `Collections[0]`（session 集合）写入并删掉文件退路 `~/.gemini/antigravity-cli/antigravity-oauth-token`；agy 只认 `aliases/default`，读不了钥匙串又无文件 → `Silent sign-in failed` → 所有会话 `Authentication required`。事务把该运行时故障误判为目标账号异常（`target-runtime-not-ready`），连续排除健康号，最终 `low-headroom-fallback` 选中周剩 0.97% 的残血号。
- **修复 1：凭据存储契约与 agy 对齐**（`runtime/linux-cred-helper.py`）：
  - `_open_keyring()` 只解析 `aliases/default`；别名为 `/`、读取失败、集合锁定、服务不存在一律 `KeyringUnavailable` → 文件退路。**删除 `Collections[0]` 回退**，绝不使用非 default 集合。
  - 新增 `name_has_owner` 守卫：插件不再经 D-Bus 自动激活 `org.freedesktop.secrets`（避免激活出无 default 集合的钥匙串）；即使被其他进程激活，严格别名解析仍保证不使用坏钥匙串。
  - **不再删除文件退路**：`write_keyring()` 移除删文件逻辑；`write_credential()` 改为双写——钥匙串写入并读回校验后，把同一凭据镜像到文件（尽力而为，失败仅 stderr 诊断）；钥匙串可用但写入失败时**不**退文件（agy 钥匙串优先，旧钥匙串值会遮蔽新文件）。取舍论证见 report-fix.md：agy 读取优先级为钥匙串→文件，双写保持一致才能保证钥匙串后来不可读时文件兜底仍是同一账号；钥匙串不可用时写文件，agy 同样读不了钥匙串而读文件，两侧视图一致。
  - 读取路径 `read_credential()` 保持钥匙串优先→文件，与 agy 完全同口径，插件认定的"当前账号"= agy 实际登录账号。
  - Windows 侧审计（`runtime/WinCredHelper.cs` / `server/wincred.ts`）：单一权威存储（CredReadW/CredWriteW 同一 target `gemini:antigravity`，GENERIC/LOCAL_MACHINE），写后读回校验，无文件退路、无删除动作，不存在同类"写到别处又删掉 agy 唯一可读来源"模式；Windows 生产切号一直正常亦为契约一致的运行证据。零改动。
- **修复 2：切号失败归因阶梯**（`runtime/agy-bridge.mjs`、`server/runtime-broker.ts`、`server/transaction.ts`、`server/state.ts`、`index.server.ts`）：
  - 桥接把原 email 日志轮询升级为运行时鉴权证据扫描（同一 64KiB 尾部读取）：`OAuth: authenticated successfully as <email>` → authenticated；`Silent sign-in failed` → runtime-auth-failed；`invalid_grant/ACCOUNT_BANNED/validation_required` → account-auth-error。证据经 state/hello 控制帧上报，子进程重生即重置重扫。
  - broker 新增 `RuntimeAuthEvidence` 快照字段与按 agent 的证据留存（桥退出/断连后仍可取证，TTL 1h、上限 256），`authEvidence(agentId, notBefore)` 只返回本轮核验开始后的新鲜证据。
  - `#handleIncompleteReload` 全未核验分支改为归因阶梯：(a) 运行时整体未登录或同一会话在 ≥2 个不同账号下同类失败（事务级 `sessionFailureLedger` 台账，跨兜底重置保留）→ 判为运行时/会话故障，**停止换号、不排除任何账号**，停在可恢复态并明确提示；(b) 仅账号级证据（登录邮箱不符、invalid_grant/封禁/需验证）才排除账号走兜底；(c) 运行时已核验登录目标账号但会话仍失败 → 有界重试后**仅隔离会话**（skipped: session-reload-failed），不排除账号；(d) 无结论证据 → 有界重试后停在可恢复态，**绝不在无账号级证据时排除账号**（废止旧 `target-runtime-not-ready` 两轮即排除的行为）。
  - 事务新增 `exclusionReasons`（每账号排除原因）与 `sessionFailureLedger`（每会话跨账号失败台账，上限 16 条/会话），旧 state.json 兼容加载。
- **修复 3：残血兜底约束**（`server/election.ts`）：
  - 非额度失败排除否决第三梯队：`excludedAccountReasons` 中任一排除原因不是 `target-not-fresh`（额度原因）即禁用 `low-headroom-fallback`；缺失原因按失败排除 fail-closed。健康号因切号失败被排除不再成为切残血号的理由。
  - 可用门槛：第三梯队候选须 weekly >= 1% 且 5h >= 1%（`LOW_HEADROOM_MIN_WEEKLY/5H`），低于门槛一次回合即耗尽、无实际收益（事故 0.97% 周剩号被拒）。
  - 无降级守卫：兜底目标瓶颈 min(weekly,5h) 须严格大于当前账号瓶颈（硬切/兜底选举当前账号按定义已耗尽，瓶颈 0；预览以硬切时刻为锚传 0，保持面板预览与实际切号 100% 一致的既有契约）。
  - 梯队核心过滤后为空时返回 `no-eligible-account` wait（修复原非空断言在池被过滤空时的潜在崩溃）。
- **测试**：新增 `tests/bridge-auth-evidence.test.ts` 3 条进程级用例（silent-signin 证据上报+退出后留存+新鲜度过滤、authenticated 证据、invalid_grant 账号级证据）；`tests/linux-cred-helper.test.mjs` 新增别名解析/激活守卫/双写/事故复现 12 组断言（含 default 别名 `/` 仅 session 集合时写入不得删文件且落文件）；`tests/transaction.test.ts` 新增事故复现（3 会话 Authentication required → 不排除不换号、修复后收敛）、账号已核验仅隔离会话、跨账号同类失败停止换号、账号级证据仍排除兜底 4 条，重写旧"两轮即排除"用例为新契约（依据需求变更，非放宽）；`tests/election.test.ts` 新增 5 条兜底约束用例；`tests/runtime-fake-acp.mjs` 增加 TEST_RUNTIME_AUTH_FAILURE 故障模式。
- **门禁（公司-pc Windows）**：`npm test` 主套件 506 条（504 通过 / 0 失败 / 2 条 Windows 平台既有跳过）+ ui-structure 16/16；`typecheck` 零错误；`build:check` check-host-compile PASS host=0.21.5 installedSdk=0.21.5 + UI 契约 7 文件干净；`release-selftest` 21/21。Linux 门禁由主控在 cage 另行执行。
- 跨端底线不变：`requirements.paseo: ">=0.21.5"`；`server/runtime-assets.generated.ts` 经 `npm run generate:runtime` 同步再生成。

## v0.7.12（2026-12-17）

### 状态订阅断线自愈 + >=0.21.5 底线（提交 16cfe17、2724b30，发布 05ea650）

- **订阅重启自愈**：新增 `client/use-status-subscription.ts` 共享 hook（参照 dsh-orchestrator 设置屏已验证的 subscriptionEpoch + 有界退避模式）：订阅 closed/error 时按 2s/5s/10s 有界退避递增 `reconnectSeq` 重订阅；恢复 live 立即清零退避计数并停止账号屏 4 秒兜底轮询；退避上限耗尽后监听当前主机恢复 online 的上升沿或 AppState active，重置退避并立即重连，避免永久僵死。接线 PC 侧栏底部 AccountsItem 与账号屏；`accounts.status` 订阅输入向后兼容允许可选 `reconnectSeq`（服务端不消费）。
- **底线提升**：`requirements.paseo` 提升至 `>=0.21.5`；OVERVIEW 同步。版本号、4 个模板脚本、`runtime/`、rankTieredCandidates 选举核心、审计 op 白名单与凭据隔离均未触碰；`embed-runtime --check` 零差异。
- **测试**：新增 `tests/client-status-subscription.test.mjs` 确定性假定时器套件（退避递增、live 清零、host-online/AppState 恢复沿、轮询即停）；sidebar-entry harness 表面扩展；新增 4 条 G2 closed/error 硬约束场景（G2 共 16 例）；ui-structure 场景扩充。
- **门禁模板同步**：统一 check-ui-contract 模板同步（0.21.5 provenance，提交 2724b30）。
- **版本理由**：缺陷修复（守护进程重启/热升级后订阅不自愈），升 patch。

## v0.7.11（2026-12-17）

### R10 方案 2 三梯队选举 + agy 1.5.31 额度文案覆盖（提交 2a9269b，发布 83baf72）

- **三梯队选号（R10 方案 2）**：`server/election.ts` 新增 CANDIDATE_MIN_WEEKLY/CANDIDATE_MIN_5H/PRIMARY_MIN_WEEKLY/PRIMARY_MIN_5H/EXPIRING_SOON_WINDOW_MS 常量；唯一权威梯队划分 + 排序核心由硬切、空闲软切与面板预览（previewStandbyCandidate）共用，面板预告与实际切号 100% 一致。第一梯队 = 主力健康号（周剩 >= 20% 且 5h >= 15%）∪ 48h 临期收尾健康号；第二梯队 = 其余健康号（周剩 > 5% 且 5h >= 10%），仅当第一梯队为空时启用；第三梯队 = 残血兜底按剩余瓶颈能力降序（仅硬切/预览，静默预切永不切入）。健康梯队内保持锚定核心顺序：24h 周重置档 → 周剩余档 → 5h 档 → 平局决胜。
- **软切准入收紧**：`hasSoftSwitchCandidateHeadroom` 统一为 5h >= 20% 且周剩严格 > 5%，与切号前目标活体核验共用单一权威（index.server.ts）。
- **agy 1.5.31 额度文案覆盖**：`runtime/agy-bridge.mjs` NOTICE_RE/isQuotaError 新增软额度变体 `You've reached your quota limit. Resets ...`（与 Individual quota reached 并列）；末行/空行/代码围栏守卫不变；`server/runtime-assets.generated.ts` 再生成（embed-runtime --check 零差异）。
- **文档**：OVERVIEW 同步（方案 2 梯队 + 软切周剩严格下限 + 硬约束 5 升级说明；硬约束 1–4 不变）。
- **测试**：election.test.ts R10 契约调整（残血抢位夹具）+ 10 条新回归（5%/3% 边界、5h-2% 抢位、24h 临期第一梯队、72h 尾料第二梯队、48h 窗口边界、第二梯队降级、全残血 soft-keep/hard-fallback、软切严格 ->5%、跨梯队预览一致、常量/headroom 权威）；bridge-reload.test.ts 1.5.31 notice 变体 + 闭合/未闭合围栏隔离 + 尾随行守卫 + 非 end_turn 守卫 + 错误消息分支；auto-continue.test.ts G2 新通知优先于续跑。
- **版本理由**：选举策略按用户拍板的 R10 方案 2 升级 + 文案兼容，无新增用户可感知功能面，升 patch。

## v0.7.10（2026-12-16）

### open-retry 预算守卫补齐 + G2 ui-structure 运行时门禁 + SDK 0.21.5 对齐

- **测试清理抗 Windows 瞬时句柄竞态**：`tests/transaction.test.ts` 全部 58 处 finally 临时目录清理统一加 `maxRetries: 5, retryDelay: 50`，消除高负载下偶发 `ENOTEMPTY`（断言本身不受影响；阶段 2 集成体检曾捕获一例，单跑即过）。
- **open-retry 预算守卫**（`runtime/agy-bridge.mjs`）：会话打开重试的总预算此前只在发起重试时检查，退避醒来、reinit 初始化与 reopen 私有 open 三个阶段可能越过预算继续拉起尝试。本次补齐：
  - 新增 `openRetryConfig.minAttemptMs`（一次有效 initialize+open 握手的最小时间；默认 40s 预算下 5s，小预算按 budget/4 缩放并钳制在 [0, budget/2]，可经 `AGY_OPEN_RETRY_MIN_ATTEMPT_MS` 覆写）；`openRetryCanRetry` 改为「剩余预算 − 本次退避 ≥ minAttemptMs」才允许重试，不足直接失败结算，不再重启子进程。
  - 退避醒来先核预算：剩余耗尽立即以 `open-retry-budget-exhausted` 失败结算并终止子进程；reinit 的 `initTimer` 被剩余预算上限钳制，绝不越过总预算。
  - reopen 前核预算（耗尽走 `reopen-budget-exhausted`）；reopen 阶段新增 `openTimer`，私有 open 响应卡死时在剩余预算到达点以 `reopen-timeout` 精准中断，响应到达即解除；各处失败/放弃/清理路径统一清理 `openTimer`。
  - 回归：新增 `tests/open-retry-budget.test.ts` 3 条进程级用例（reopen 卡死精准中断且迟到响应不二次结算、剩余不足 backoff+minAttemptMs 快失败不拉第 2 次子进程、reinit initTimer 预算钳制）；`tests/open-model-config-retry.test.ts` 场景 5b 契约适配；`tests/runtime-fake-open-retry.mjs` 增加 `TEST_OPEN_DELAY_ATTEMPT` 延迟控制。
- **G2 ui-structure 运行时结构门禁**：自 requirement-checklist 原样复制 canonical-v3 整套替身到 `scripts/ui-structure/`（alignment-guard / redirects / rn-mock / ui-doubles / client-mock / sdk-mock / harness-state / structure-check / uncovered-entry / node-test-adapter / vitest-adapter 及 .d.mts 声明）。运行器选 node-test-adapter 分支（与本仓 `node --test` 主测试一致，不引入 vitest）：esbuild 转译 TS/JSX + react-test-renderer 真实渲染，对齐守卫在任何场景加载前强制 installed SDK === package.json 声明。新增 `tests/ui-structure/antigravity-accounts.structure.test.tsx` 12 条真实渲染场景，在 UI 层保护用户硬约束：①PC 底部单 Pressable 行、点击直进账号配置面板（不跳 usage）、5h+wk 双计量与空池/缓存兜底；②移动端顶部当前账号 5h + 全池周额度在活体/订阅推送/刷新失败断连缓存降级态始终展示；③移动端 contribute 注册 addSettingsScreen(id=accounts)；④「剩余优先」排序只读周额度（5h 倒挂夹具证明不掺 5h）。⑤选举顺序（周重置档→周额度→5h）为服务端 election.ts 职责，由既有 election.test.ts 覆盖，不在 UI 套件重测。每个渲染态断言 assertCleanStructure（U1–U7）与 Pressable 零嵌套；本插件用自定义 View 卡片，属 N/A adopter。`test:ui-structure` 已纳入默认 `npm test`。
- **SDK 对齐 0.21.5**：`@getpaseo/plugin`（devDependencies）与 `@getpaseo/client`（dependencies）锁定 `0.21.5`；新增 devDep esbuild 0.28.2、react-test-renderer 19.1.0（与 react 完全一致）、@types/react-test-renderer 19.3.1。`requirements.paseo` 保持 `>=0.21.4`（未使用 0.21.5 新增 API，跨端底线不变）。
- 门禁（PASEO_SERVER_DIR 指向 @getpaseo/server@0.21.5）：`generate:runtime` 产物与源一致；`typecheck` 零错误；`build:check` check-host-compile PASS host=0.21.5 installedSdk=0.21.5（声明/宿主/安装三方对齐）+ check-ui-contract 6 个客户端可达文件干净；`npm test` 主套件 473 条（471 通过 / 0 失败 / 2 条 Windows 平台既有跳过）+ ui-structure 12/12；alignment-guard PASS（installed SDK 0.21.5；导出面 9/30/33 全对齐）。

## v0.7.6

### 测试时序加固（仅测试，运行时与 v0.7.5 字节一致）

- v0.7.5 发布后负载复测暴露新增 R3 测试的构造竞态：固定 sleep 关闸门与延迟结算在 CPU 负载下会倒置。改为以 chunk 到达事件同步关闸门时机并加大延迟裕量；R2 内层延迟裕量同步加大。断言零削弱。
- 同轮复测捕获两类 Windows 环境性偶发（非逻辑缺陷，单跑与重跑均通过）：临时目录清理 ENOTEMPTY（文件锁竞态，断言本身全过）、wincred 助手资产 EPERM（杀毒/索引器文件锁）。完整输出留档非入库工作目录 evidence/v075-fulltest.txt。

## v0.7.5

### 契约修复：切号闸门期间的自动续跑统一走事务 interrupt 权威路径（返工 v0.7.4 G4 规格缺陷）

- **缺陷**（错误在 v0.7.4 派单的 G4 规格）：gate(blocked:true) 时 bridge 抢先把被扣住的外层回合按 cancelled 结算，绕过了 v0.7.3 契约中切号续上的唯一登记入口 `#interruptBusySessions`——drain 看到会话已空闲便不中断、不登记 interruptedIds 与 switch resume，切号完成后会话悄无声息停住；检测时 blocked 直接放行错误回合同理。
- **修复**（往前修，不改写已发布历史）：
  - 删除 gate 分支的 `abortAllContinuations`。闸门关闭时被扣住的外层回合继续扣住、保留在 parentRequests（busy=true），drain 经 `hasTurnInFlight` 看到在途 → `cancelAgent` → bridge 既有 user-cancel 路径按 cancelled 结算 → 事务登记 interruptedIds 与 switch resume，切号结算后恰好续上一次。
  - 新增**停靠态（docked）**：退避定时器到期时若 blocked，不发内层 prompt，注入停靠提示并等待；闸门重开（软切提交前放弃/回滚等）自动从停靠处发出内层 prompt 继续原流程。停靠期间 cancel、新 prompt/steer、closing 照常中止。
  - 检测时若闸门已关闭：不再放行错误回合，同样扣住并停靠（计入次数与熔断），交给事务 interrupt 或闸门重开处理。G2 额度/鉴权/noticeExcluded 互斥优先级不变。
  - closing 与父断开保留自行中止兜底（正常流程 drain 就绪后才 closing），closing 兜底输出 warn 级结构化日志 `reason=closing-while-held` 便于发现竞态。
- **前提核实**（停止条件第一条，隔离实测）：被扣住回合在 Paseo 侧 activeTurn 持续存在——同一 turnId 横跨退避+内层+结算共 15.997s 不变（证据 v075-held-activeturn.json），`#interruptBusySessions` 的 `activeTurn` 前提满足。
- **测试**：新增 R1（进程级停靠+cancel 结算+spool 零误登记；引擎级 interruptedIds 登记+switch resume 恰好一次）、R2（内层在途闸门关闭不被 bridge 取消）、R3（闸门已关时检测扣住停靠不放行）、R4（停靠后闸门重开自动恢复、计数正确）；v0.7.4 原"gate 立即中止"断言按返工单第二节新契约重写（依据契约变更，非放宽）；G1–G6 其余断言全部保持。隔离补测用测试控制通道直接给 bridge 发 gate（真实 agy + 故障 shim）：停靠不结算不发内层、busy=true、重开恢复 end_turn、无幽灵气泡（证据 v075-dock-report.txt）。
- 门禁：446/446 测试、typecheck、build:check（host=0.21.3）、release-selftest 8/8 全绿。

## v0.7.4

### 生成重试耗尽时，回合内透明自动续跑（方案 A，用户可见变化）

- **这是对闭源 agy 组件缺陷的受控缓解，不是根治**：agy（尤其 Orchestrator/Neon 执行子模型）在生成重试耗尽后把 executor 错误当作普通 `agent_message_chunk` 文本输出并以 `stopReason:"end_turn"` 正常结算 `session/prompt`，Paseo 因此认为回合正常结束（question-push 会误推"已完成"），用户手动发"继续"才能恢复。本协议事实已用真实 agy acp 探针实测确认（正常 end_turn 流形态、实时流不回显 user_message_chunk、session/load 逐条回放 user_message_chunk、session/cancel 以 cancelled 结算）。
- `runtime/agy-bridge.mjs` 复用既有 end_turn 尾文本观测框架（noticeText 累积 + 代码块围栏纪律）新增两行尾特征检测（`⚠ agent executor error: generating and executing: A response attempt was discarded due to a generation error` + `Output retries exhausted after \d+ attempts`）。命中后扣住外层响应，注入轻量提示，退避 3s→8s→15s 后用私有字符串 JSON-RPC id 向同一 sessionId 发内层 `session/prompt("继续"+固定标记)`；内层 update 透传进同一外层回合，内层结果结算外层请求；内层再命中则按护栏继续或放行。
- 护栏：G1 严格尾文本+围栏外匹配（围栏内引用、"> " 前缀、正文讨论、后续文本一律不触发，有测试）；G2 额度错误/额度 notice/鉴权/用户 cancel（noticeExcluded）/blocked/closing 任一命中不续跑，额度与切号优先级始终更高；G3 单外层回合最多 3 次、每会话 10 分钟滑动窗口超 6 次熔断，耗尽/熔断放行 end_turn 并注入"已停止自动续跑，请手动处理"；G4 退避/内层期间 Paseo cancel、新 prompt/steer、closing、父断开任一发生立即让出（内层在途先向 agy 发 session/cancel），外层按 cancelled 结算——与 v0.7.3 兼容：退避期外层请求保留在 parentRequests（busy=true，hasTurnInFlight 视为在途，drain 可中断不卡），内层 prompt 走专用路径不经过闸门拒绝路径（gate-blocked spool 零登记），cancelled 结算不产生"被拒消息"补发；**注：原 G4 规格中"gate(blocked) 立即中止"与 v0.7.3 事务 interrupt 唯一登记入口契约冲突，已由 v0.7.5 改为闸门停靠、中断统一走事务路径**；G5 开关默认开启，maxPerTurn/breakerMax 经设置开关行与 set-auto-continue RPC 热更新（broker 控制消息推送，hello 同步），每次续跑输出结构化日志（控制通道转发到插件日志，仅 agentId/native sessionId/次数/退避/结果，无凭据邮箱）。
- G6 重载回放无幽灵继续：内层 prompt 携带固定标记 `<!-- paseo-agy-auto-continue:v1 -->`，实时流与 session/load 回放中含标记的 user_message_chunk 整条确定性丢弃（不做内容猜测）；用户自发消息不受影响（实测回放后时间线无幽灵气泡、原消息完好）。对照实验证明：无续跑的普通 antigravity 会话重载同样出现宿主固有 `provider_history.diverged`（回放 prompt id 与活体提交 id 不匹配，0.21.4 实测），续跑不加剧该现象。
- 修复：退避 env 覆盖解析空串时 `Number('')===0` 会把生产默认退避塌缩为 0（真实链路首轮暴露）——先过滤空串，新增回归断言默认"3 秒"。测试 shim 子进程退出后释放 stdin/readline 句柄，避免宿主版本探测挂起。
- 新增 `tests/agy-fault-injection-shim.mjs`（仅测试用故障注入，透明转发真实 agy acp，前 N 个 end_turn 前追加两行错误文本；绝不进入生产路径）与 `tests/auto-continue.test.ts` 12 个进程级测试（G1–G6、额度并发、配置热更、空串退避回归）；`tests/runtime-fake-acp.mjs` 增标记 prompt/cancel 结算/延迟结算/回放注入能力。
- 真实链路验证在隔离 Paseo home（独立端口 16799、关闭自动切号、无注册账号故额度巡检不触发）完成：单回合流式续跑、无多余用户气泡、中途停止干净退出、重载回放无幽灵；证据见非入库工作目录 evidence/v074-realchain/。gate 中途触发与 drain 让出由进程级测试覆盖，生产升级后观察。
- 跨端底线不变：`requirements.paseo: ">=0.21.2"`；设置开关行使用 RN 原语与 theme 色，桌面/移动共用组件。`server/runtime-assets.generated.ts` 已再生成。

## v0.7.3

### 缺陷 A 修复：硬切号 drain 不再把「等待子会话」当成「有回合在跑」

- 新增语义明确的在途回合判定 `hasTurnInFlight(session, bridge)`（`server/paseo-client.ts`）：`status === "running"`、待审批（`attentionReason === "permission"`，回合仍 active、桥接 prompt 请求仍在途）或桥接层存在在途 ACP 工作（`bridge.busy`）。等待子会话（`waitingOn`）与后台工作计数不属于在途回合：中断它们是空操作，其等待订阅也不受 agy 子进程重启影响。
- 硬切号 drain 及其后续核对（`server/transaction.ts` busyAgents 判定）改用该判定：只要有父会话长时间等待子会话，硬切号不再被无限期卡住（2026-12-15 事故：drain 每轮约 17 秒超时重试 14 次、闸门关闭近 5 分钟）。软切换（空闲预切换）的 pre-commit busyAgents 与最终瞬时核对保留完整 `isSessionBusy` 空闲守卫——预切换是机会主义静默操作，`waitingOn` 预示通知即将到达，此时预切只会推迟通知；缺陷 B 落地后守卫是质量选择而非正确性必需。
- `isSessionBusy` 其余调用点（回退选号需求组、tick 轮询频率、软切换 pre-lock 与准入、快照需求展示）均为需求启发或空闲守卫，逐一审计后保留原语义，详见发布回报归类表。

### 缺陷 B 修复：切号闸门期间被拒的消息「不丢、不重、按序」补发

- 登记（拒绝点同步落盘）：`runtime/agy-bridge.mjs` 三处拒绝路径（blocked 闸门、closing、ended+closing 保持期）对 `session/prompt`/`session/steer` 统一在回复 BLOCKED_MSG 之前原子写入 `dataDir/blocked-prompts/<at>-<seq>-<blockedId>.json`（agentId、native sessionId、method、时间戳、桥内单调序号、原文本与原始内容块）。closeAll 后控制 socket 已结束但 ACP stdio 仍拒绝最长 120 秒——文件是权威，控制通道只发 best-effort 即时通知（broker 转发 wakeTick）。写失败入内存队列后续补写；顺带修复 `sendControl` 向已结束 socket 写入触发未处理流错误杀死桥接的隐患。
- 摄入（统一账本）：新模块 `server/blocked-prompts.ts` 读取/确认 spool；`SwitchEngine.ingestBlockedPrompts()` 在启动、每轮 tick 与每次派发前幂等摄入 `pendingResumes`（新 origin `gate-blocked`，`turnId=gate:<blockedId>`，复用 `resumeDedupKey`/`sentKeys` 与两阶段 prepared→dispatched→确认派发，不另起平行机制）。时间线权威富化：定位被拒消息自身的 user_message（最后一条全文匹配且回合未被消费者）得到 `timelineSeqEnd` 边界与 `originalMessageId`；两条 spool 记录指向同一被拒消息（宿主重试）按时间线身份去重。state 更新成功后才删除 spool 文件，任意崩溃点重摄入不丢不重。
- 派发（结算后按序恰好一次）：事务结算（ready/canceled，含取消与软切放弃，两条放弃路径补 `triggerResumes("all")`）后，每会话仅当更早的 gate-blocked 条目已结算才派发下一条（needs-user-check 头条同样挡队列）；补发原文而非 CONTINUATION_PROMPT。B4 权威判定：合成 messageId 已被消费，或时间线上存在晚于被拒边界、同 originalMessageId 或全文精确匹配且回合已消费/正在跑的 user_message → 记 sentKey 跳过，绝不模糊猜测；部分人工补发不连坐丢弃其余条目。gate-blocked 不用 `hasNewActivityAfterTurn` 丢弃（通知是新信息，会话前进不作废它），`pruneStaleResumes` 与 dispatched 对账同样特化。空文本/超 256KB 文本置 `gateUndeliverable` + needs-user-check 显式 surfaced，不自动截断补发、不被重试按钮重置。
- 传输门槛沿用既有续跑哲学：会话空闲、桥就绪于当前账号、当前模型组额度新鲜正值；回滚到耗尽账号时通知等待自动切号/额度恢复，不空掷失败回合。与 quota-notice/quota-error 续跑共存：不同 turnId/dedup 键互不重复，补发通知若因额度失败则按其新回合走既有限额续跑。
- UI/日志：会话明细显示「已登记待补发 / 已补发正在确认 / 排队条数」，needsUserCheck 扩展到会话任一条目；daemon 日志新增 `gate-blocked registered/redelivered/superseded` 结构化行（仅 agentId/blockedId/method/字节数，无邮箱无内容）。
- schema：`pendingResumeSchema` origin 增加 `gate-blocked`，新增可选 `text`/`gateSeq`/`originalMessageId`/`gateUndeliverable`；旧 state.json 兼容加载，gate-blocked 无 TTL（不丢）。

### 测试

- `tests/transaction.test.ts` 新增 6 个回归：场景 1（waitingOn 空闲父会话硬切号不阻塞、不被中断、结算后通知原文可达，软切对照仍放弃）；场景 2（两条被拒通知按序恰好一次、spool ack 时机、崩溃重摄入不重发；重启 dispatched 未确认不重发、60 秒 surfaced、显式重试原文补发；人工已补发跳过且不丢弃其余；needs-user-check 头条保序、不可补发头条不被自动重试）；场景 3（running / idle+bridge.busy / idle+permission 仍先中断再切，waitingOn 会话不被中断）。既有 51 个断言零削弱。
- `tests/gate-blocked.test.ts` 新增进程级回归：真实桥接进程闸门拒 2 prompt+1 steer 有序落盘、closing 保持期拒绝落盘、非 prompt 协议操作不登记、broker 重启文件存活、真实 StateStore 摄入→按序原文补发恰好一次→spool 清空；spool 读取排序/坏文件跳过/ack 边界。
- `tests/paseo-client.test.ts` 新增 `hasTurnInFlight` 与 `gateBlockedAlreadyRedelivered`/`timelineTurnConsumed` 单元断言。
- 跨端底线不变：`requirements.paseo: ">=0.21.2"`、`@getpaseo/plugin: "0.21.3"`；`server/runtime-assets.generated.ts` 经 `npm run generate:runtime` 同步再生成。

## v0.7.2

### 移动端「...」更多菜单直达入口（用户可见变化，PC 端零改动）

- 移动端（`ios` / `android`）在宿主左下角「...」更多抽屉新增原生菜单行：`addSidebarFooterItem` 注册专用组件 `MobileAccountsMenuItem`，使用官方 `SidebarRow`，由宿主渲染为与「已归档」「计划」同款样式的原生 `DropdownMenuItem`，点击直达账号管理页并自动收起抽屉与侧栏。该入口是纯导航快捷方式：不画进度条、不额外订阅 snapshot；图标为稳定的 `AntigravityMenuIcon`（透传宿主 `size`/`color` 的 `ProviderIcon provider="antigravity"`）。
- 保留移动端设置页入口（`addSettingsScreen`，`KeyRound`）与 `addScreen("accounts")` 通知路由；注册顺序为 screen → footer 菜单行 → 设置页 → Command Center，逆序清理。`addSidebarHeaderItem` 仍不使用。
- PC 桌面端（`web`）底部入口 `AccountsItem` 的原生单行进度条、中性配色、`fontSize` 与 `openScreen({ screenId: "accounts" })` 行为零改动；`runtime/`、`server/election.ts`、`client/view-state.ts` 排序逻辑零改动。

### P1 修复：裸客户端空闲守卫补全

- `server/paseo-client.ts` `listAntigravitySessions()` 的裸客户端 `client.fetchAgents` 分支补齐 `...idleGuardFields(agent)`，与 `api` 分支完全一致地透出 `waitingOn` / `backgroundWorkCount` / `attentionReason`，消除无 handler API 的调用路径（含 `idle-soft` 软切号前门禁）绕过空闲守卫的问题。
- `tests/paseo-client.test.ts` 新增裸客户端回归：`api` 为 `undefined` 时，`waitingOn: 1`、`backgroundWork: { count: 1 }`、`attentionReason: "permission"` 三种信号即使 `status: "idle"` 也保留守卫字段并使 `isSessionBusy()` 判忙；真实空闲会话仍判闲。

### P2 内存优化：服务端切换公开 lean 客户端

- `server/paseo-client.ts` 由 `@getpaseo/client/node` 的 `createHostClient` 切换为公开 `@getpaseo/client/node/lean` 的 `createLeanHostClient`（信封级协议解析，加载时不再求值 11.5 MB AOT 验证器与完整 Zod 消息 schema；relay E2EE 仅配对连接时动态加载）。连接参数与业务逻辑零改动；本插件仅连本机回环，永远不会触发 routed-host 路径（AOT 的唯一延迟加载入口）。
- 实测（宿主真实编译器 `compileTarget(entry,"server")` 纯内存 bundle + `node --expose-gc`，各 3 次取中位）：加载后堆常驻增量 35.29 MB → 22.77 MB（−12.52 MB）；直接导入入口对比 20.73 MB → 3.63 MB。server bundle 体积基本不变（12,562,567 → 12,562,866 字节），因 SDK 的 routed-host 动态导入仍把完整客户端文本以惰性模块形式留在 bundle 中，但加载时不求值。详见 STAGE1-D1.md。

### 测试

- `tests/sidebar-entry.test.mjs`：UI mock 增加 `SidebarRow`；桌面断言改为「渲染树不含 `SidebarRow`」（不再整文件源码正则，避免误杀移动端菜单组件）；移动端用例改断言新注册顺序、逆序清理与 `MobileAccountsMenuItem` 渲染契约（`label`/`active` 跟随 `currentScreen`/`onPress` 打开 accounts/图标渲染 `ProviderIcon`，无进度条 `View`）。
- 跨端底线不变：`requirements.paseo: ">=0.21.2"`、`@getpaseo/plugin: "0.21.3"`。

## v0.7.0

### 自动切号选举算法重构（批注 3，用户可见变化）

- 选主优先级重排为三层：① 周额度重置时间档——重置时间比池中最早锚点早超过 24 小时的账号直接优先（`WEEKLY_RESET_TIER_TOLERANCE_MS`），同档（相差 ≤24 小时）不再互相挡路；② 同档内周剩余额度更多者优先（沿用动态 2% 容差、低于 10% 收缩）；③ 周档相同时 5 小时剩余额度更多者优先。
- 新增 `WEEKLY_WINDOW_MS`（7 天）与 `effectiveWeeklyResetAt`：未启动的 100% 满血账号（无 `weeklyResetAt`）按 `now + 7d` 锚定——不会击败只剩 1~2 天重置且额度可用的账号，但会击败同样约 7 天后重置而额度更低的账号；部分额度且无重置读数的账号不参与重置档筛除，全池无锚点时退化为纯额度排序。
- 同档平局决胜顺序统一为：更早周重置 → 更早 5h 重置 → 更多周剩余 → 更多 5h 剩余 → 最久未用 → accountId。`pickTopCandidate` / `rankEligibleCandidates` / `electAccount` / `previewStandbyCandidate` 共用同一排序并透传 `now`；`idle-soft` 前置准入阈值不变；`reasonCode` / `reasonText` / `previewText` 更新为反映「周重置早 → 周额度多 → 5h 额度多」的新词汇。

### 安全与并发修复

- `account-provider` 审计行不再出现明文邮箱：`#audit` 经仓库统一 `maskEmails` 脱敏（`[email-redacted]`），op/result/时间保留，凭据零日志契约不变。
- `account-provider.refreshQuota` 改走 `QuotaStore.fetchAccountQuota` 注入委托：遵守单飞去重、单账号读退避与 HostHealth 熔断统计，不再裸调后台 `fetchQuota` 绕过三者；归一化读数按原窗口视图渲染，响应形状不变。

### 底层性能优化（PC/移动端 UI 表现零变化）

- `statusUpdates` 推送按稳定内容签名去重：排除 `revision` 计数、`checkedAt` 心跳与瞬时 `quotaRefresh` 进度，保留全部 UI 实际字段；首次连接与显式触发仍立即推送，15 秒保活定时器仅在内容真正变化时推送全量快照。
- `reconcileLaunchMode` 收敛后缓存 bridge 文件与 `config.json` 的 mtime/size 身份：稳态 tick 只做两次 stat，不再每 30 秒读盘算 SHA-256、重读配置与重复遗留覆写扫描；启动、文件变更/缺失、手动刷新时强制完整重对账；未收敛（清理挂起/配置不可读）永不缓存，tick 重试语义不变。

### 子进程原语统一

- `paseo-client`（where.exe / which）、`bootstrap-tools`（msiexec / dpkg-deb）短命令迁移至 SDK `execCommand`（内置 windowsHide、超时与安全 argv 引号）。
- `managed-backend` 常驻服务默认改用 SDK `spawnProcess` 启动，终止对接 SDK `terminateProcess`（Windows 进程树 taskkill /T /F）；terminate 可注入，测试假子进程不走真实 taskkill。
- `wincred` 凭据助手保留 `promisify(execFile)`：写回放安全依赖 `child.pid` 判定「已启动/未启动」与 execFile 的 killed/code 错误分类，SDK `execCommand` 不暴露子进程句柄，已在源码显式说明边界。
- `runtime/agy-bridge.mjs` 零依赖独立运行契约零改动（`git diff -- runtime/` 为空）。

### 测试

- 更新受旧排序影响的既有选举单测，新增批注 3 六组覆盖（>24h 重置优先、≤24h 同档周额度决胜、未启动满血锚定、5h 第三优先级、preview 与 elect 一致、全池无锚点退化）及常量/锚点规则断言；新增审计脱敏与单飞复用回归、快照签名易变字段排除与 UI 字段敏感回归；managed-backend 测试注入假 terminate 保持 402+ 单测语义。

## v0.6.2

### 5 小时与全账号周额度永不隐藏（用户可见变化）

- 顶部原生用量条、Usage 面板与 PC 侧栏底部入口的当前账号 5 小时额度（`5h`）和所有账号周额度（`wk`）改为「新鲜优先 + 永久缓存兜底」：刷新失败、网络中断、跨重置点或长时间空闲时继续展示最后一次有效缓存读数，不再把任一项清空为占位符；缓存读数仍透传 `staleReason`，供服务端判断是否需要温和补刷，同时已过期的重置倒计时不再展示。
- 无活跃会话时的空闲单账号轮询周期从 30 分钟收紧到 12 分钟（低于 15 分钟缓存新鲜上限并留出余量），让空闲主机上的 5 小时读数保持新鲜。
- `UsageSource` 在启动首刷以及检测到 5 小时读数缺失或仅剩缓存时，改走 `fetchAccountQuota` 共享读做有界自愈（8 秒上限、120 秒冷却、超时取消），消除重启竞态与首次点击刷新的漏刷；共享读与刷新去重、遵守退避，且不阻塞用量面板。

### 测试

- 更新并补充 `tests/quota-summary.test.ts`、`tests/usage-source.test.ts`、`tests/sidebar-entry.test.mjs`：超龄 / 跨重置 / 账号受限缓存仍显示、新鲜与过期样本共同计入周均值、首刷与跨重置自愈、自愈失败或超时仍返回双窗口、超时取消信号、120 秒冷却边界，以及彻底无历史读数时的占位符。

## v0.6.1

### 账号管理页排序统一改用周额度（用户可见变化）

- 「剩余优先」与「最早重置」两种排序统一改以周额度窗口作为对比数据：`shared/quota-summary.ts` 新增 `isWeeklyAccountWindowLabel` 作为全仓唯一的周窗口识别规则（兼容 `· weekly`、`· 7d`、`· 周` 及纯 `weekly` / `周`），`client/view-state.ts` 的排序改用 `weeklyRemainingOf` 与 `earliestWeeklyResetOf`，5 小时窗口彻底不参与排序，也不再作为无周窗口账号的回退依据。
- 多模型组账号按周额度瓶颈（最小剩余）与最早周重置时间参与排序；跨重置过期读数、epoch 0 与已过期重置时间不再产生误导性排序结果。
- 服务端自动切号选主逻辑零改动。

### 测试

- 补充 `tests/client-view-state.test.mjs` 回归测试：5h 与周额度反向冲突、多模型组周额度瓶颈与最早重置、无周窗口不回退 5h、跨重置 / epoch-0 / 已过期边界及同值 tie-break、多标签写法兼容。

## v0.6.0

### 顶部原生额度栏与移动端设置页入口（用户可见变化）

- 原生顶部额度栏默认同时展示当前账号 5 小时额度（`5h`）与所有账号周额度（`wk`）：`server/usage-source.ts` 中两个窗口均改为 `windowFromUsedPct({ ..., summary: true, ... })`，不再由外层强制覆写 `summary: false`。
- 移动端（`ios` / `android`）不再注册 `addSidebarFooterItem`，移除「更多」抽屉内重复的进度条并避免多余分隔线；账号管理页迁入「设置 → 插件设置 → Antigravity 账号」（`addSettingsScreen`，`KeyRound` 图标），同时保留无侧栏占位的 `addScreen("accounts")` 路由，确保切号/耗尽通知的 `open: { type: "screen", screenId: "accounts" }` 点击仍可打开。
- PC 桌面端（`web`）完整保留 `v0.5.1` 的侧栏底部原生风格进度条（`5h`/`wk` 双条、`ProviderIcon`、静音中性灰配色）与点击跳转体验不变，Command Center 仍使用 `openScreen("accounts")`。
- 同步扩充 `tests/usage-source.test.ts` 与 `tests/sidebar-entry.test.mjs`：断言两窗口 `summary: true`（含无活跃登录仅周额度场景），并覆盖 `web` / `ios` / `android` 三平台分流、全套桌面渲染回归、注册顺序与逆序清理。

## v0.5.1

### 侧栏入口原生样式 1:1 对齐（用户可见变化）

- 侧栏底部入口与 Paseo 原生 `sidebar-usage` 行 1:1 对齐：图标改用 `foregroundMuted` 着色，不再在深色背景下发黑；两条额度进度条改为无边框、`height: 6`、`borderRadius: 3` 的静音中性灰轨道与填充（按主题深浅从公开 `surface2` / `foregroundMuted` 混色得出，全部额度状态统一中性灰，不再出现彩色条与外边框）；百分比文字跟随 `theme.fontSize.sm`（缺省 12）并使用正常字重，数字与 `5h` / `wk` 后缀在同一 `Text` 内拼接；行结构压平为图标 + 两条槽 + 两段文字，按原生 `6/4/8/4` 间距与 `minWidth: 16` 槽宽对齐上方原生行条长。

### 测试

- 同步更新 `tests/sidebar-entry.test.mjs`：覆盖 `foregroundMuted` 图标色、深浅主题中性灰混色（含 `#rgb` / `#rrggbbaa` / `rgb()` / `rgba()` 解析与无法解析时回退）、`theme.fontSize.sm` 缩放与缺省 12、正常字重与 `tabular-nums`、单文本拼接后缀、扁平 5 子元素与 `6/4/8/4` 间距，以及全部额度状态不渲染彩色条。

## v0.5.0

### 原生使用情况面板与侧栏进度条入口（用户可见变化）

- 接入 Paseo 原生「使用情况」面板来源（`Antigravity 账号池`）：提供「当前账号 5 小时」与「所有账号周额度」两个窗口，含重置倒计时与已使用/剩余百分比；自动刷新周期零额外请求，手动刷新按 30 秒节流对活跃账号做一次温和补刷（8 秒防阻塞上限，忙碌/超时/失败静默回退当前快照）。两窗口设 `summary: false`，不挤占原生摘要栏中的内置 provider 行。
- 侧栏底部入口升级为仿原生 `sidebar-usage` 风格的整行可点击进度条：Antigravity 图标与同排 `5h`/`wk` 双条（按剩余比例着色），点击整行直达账号管理页，不再额外占一行文字导航；未配置账号且无读数时显示紧凑文案兜底。
- 插件最低宿主版本要求放宽至 `>=0.21.2`，兼容移动端 App（所需插件 API 均已在 0.21.2 提供）。

### 测试

- 补充 `shared/quota-summary` 结构化汇总回归（信任边界、tone 阈值、epoch 重置过滤、15/90 分钟缓存边界、徽章逐字节向后兼容）、`server/usage-source` 回归（discover 作用域/空池、自动拉取零网络、30 秒节流 + 8 秒防阻塞温和补刷、切号 key 恒定、窗口语义与 unavailable 兜底）与侧栏进度条行回归（渲染、点击跳转、无账号文案兜底、旧 `SidebarRow` + `KeyRound` 胶囊移除），383 项全绿。

## v0.4.0

### 0.21.3 适配与侧栏布局调整（用户可见变化）

- 侧栏入口从顶部移至底部（`addSidebarFooterItem`），与 Paseo 0.21.3 原生底部入口（如「已归档」）及账号管理同区，外观风格统一；入口标题「Antigravity 账号」、图标与 Command Center 入口保持不变。
- 依赖升至 Paseo `>=0.21.3`（`@getpaseo/plugin` 与 `@getpaseo/client` 0.21.3，zod 4.6.7）。
- 通知状态日志补齐 0.21.3 新增的 `suppressed`（抑制）状态并输出抑制原因（如用户正聚焦目标代理时 `reason=focused`）；此前该状态的原因会被丢弃。日志仍不含任何凭据。

### 测试

- 新增侧栏底部入口回归：转译执行真实 `index.client.tsx`，断言 contribute 仅经 `addSidebarFooterItem` 注册（不再调用 header API）、入口 id/标题/组件正确，清理按注册的逆序解绑。
- 新增通知抑制日志回归：`suppressed/focused` 结果类型兼容且状态日志携带原因；open-hook 测试夹具补齐 0.21.3 必填的 capabilities 字段。

## v0.2.5

### 性能与可观测性改进（用户可见变化）

- 优化-高：切号选主（选举）采样新增 35 秒总预算（`ELECTION_TOTAL_BUDGET_MS`，与后台刷新 40 秒预算同量级）与可选取消信号。此前每账号仅有每尝试超时（调用点 25 秒、重试 1 次），4 账号上游抖动时最坏可阻塞 tick 约 102 秒，延迟限额核实与续跑分发，插件卸载也无法取消在飞采样。现在预算耗尽或外部取消时：在飞读取经 AbortSignal 立即中止、重试等待间隙不再发起下一次尝试、排队账号不再启动；每尝试超时同时受剩余预算约束；未完成账号仍按既有临时失败规则回退 ≤15 分钟有效缓存，无缓存则落 `skipped`（`budget-exceeded` 或 `timeout`），绝不写入账号不可用锁，`isTargetFreshForSwitch` 切号前活体核验安全链不变。三个选举调用点（后台预热、回退选号、自动切换评估）接入实例级 AbortController，插件卸载立即中止在飞采样并清理定时器与监听。
- 优化-中：选举候选 `skipReason` 改用与 refresh 视图、读失败退避一致的统一词汇（`readFailureKindOf`）：`EMPTY_QUOTA` 不再退化为 `invalid_response`，而是 `empty-quota`；429/500 等分别为 `rate-limited`/`temporary-network`。每次选举采样与决策完成输出一条结构化脱敏单行日志 `[antigravity-accounts] election {"candidates":N,"live":…,"cache":…,"skipped":…,"retriedSucceeded":…,"budgetExceeded":…,"durationMs":…,"reasonCode":"…"}`（后台预热路径 reasonCode 为 `prefetch`），不含任何邮箱、token 或账号标识；`retriedSucceeded` 直接呈现「首试失败、重试成功」，消除 attempt 级失败行被误读为选号失败的排障误导。选举路径低频（每 tick 至多一次采样加冷却门控），天然节流。

### 测试

- 新增选举总预算回归（先红后绿）：慢 backend + 4 候选 + 150ms 注入预算，断言采样在预算尺度内结束、新鲜缓存兜底、无缓存落 `budget-exceeded`、排队账号不再启动、无账号锁；每尝试超时受剩余预算约束；重试等待间隙被取消时不再发起 attempt 2；外部 AbortSignal 立即中止在飞采样且采样创建的定时器全部清理。
- 新增选举可观测性回归（先红后绿）：首试失败次试成功驱动真实采样 + 决策，断言摘要含正确 `live`/`retriedSucceeded`/`reasonCode` 且不含邮箱；`EMPTY_QUOTA`/超时/429/500 的 `skipReason` 与 `readFailure.kind` 共用统一词汇；预算耗尽在摘要中可见且缓存兜底计数正确；日志行格式单一权威纯函数测试。

## v0.2.4

### 诊断与可观测性改进（用户可见变化）

- P2-1：主机级降级横幅的服务端错误日志尾部摘要改为优先保留服务端自身的日志记录行（时间戳加级别）。此前托管服务器把上游拒绝页整页多行写入 error.log，尾部 20 行大部分是不带诊断价值的 HTML/JS 片段，真正的错误记录被挤出窗口；现在 64KB 尾部窗口内的日志记录全部优先展示，剩余位置才回填最近的其余行（保持文件顺序），脱敏规则不变。
- P2-2：主机进入、退出「主机级降级」时各向 daemon 日志写一条结构化记录（`[antigravity-accounts] host-health {"transition":"enter-degraded"|"exit-degraded", reason, at, consecutiveTemporaryCycles}`），只在状态真正变化时写，不含账号或凭据。此前降级的进入与恢复只在面板横幅可见，事后翻 daemon 日志无法判断降级的时间与持续时长。
- P2-3：结构化账号级证据的 HTML 守卫由固定标签名白名单改为通用标签形状（任意 `<标签>`、`</标签>`、`<!` 开头），HTML 文档内嵌的 JSON 字面量也不再当作结构化证据；带否定前缀的说法（如 `account is not banned`、`not permanently banned`、`no longer ACCOUNT_SUSPENDED`）不再命中账号级状态码。账号锁的判定仍然只来自肯定的结构化证据。

### 测试

- 新增按真实日志形态（日志记录行与多行 HTML/JS 拒绝页混排）编写的 error.log 尾部回归：页面不挤占日志记录、空余位置回填且仍脱敏、超过 64KB 窗口仍保持有界读取。
- 新增主机级状态迁移回调单测与经真实 QuotaStore 刷新周期的集成测试（进入、退出各恰一条，重复周期不重复），以及 daemon 日志行格式测试。
- 新增证据守卫回归：白名单外的 HTML 碎片与 HTML 文档内嵌 JSON 不加锁、否定说法不加锁、托管服务器把状态码嵌入句子的肯定措辞仍加锁。

## v0.2.3

### 误诊修复（用户可见变化）

- P1-A：企业网 UberProxy 403 HTML 拒绝页不再被误判为账号级「账号受限」锁。账号级结论（封禁/需验证/需重授权/受限）现在只来自可解析的结构化 Google 错误证据（JSON error.status/code/details.reason 中的 VALIDATION_REQUIRED、BANNED 族、AUTHORIZATION_REQUIRED/UNAUTHENTICATED/invalid_grant）或服务端显式账号禁用字段；HTML/非 JSON/无法解析的响应体与 5xx 一律归为临时观测失败（UNAVAILABLE temporary），账号保持可用、仍参与监控与切号候选。probe 诊断路径同规则；环境性 401/403 临时失败同样进入后台读退避。
- P1-B：新增主机级健康聚合。所有参与检查的账号连续 3 个检查周期临时失败（5xx/连接失败/超时/空额度/限流，含退避跳过）时进入「主机级降级」：后台 scheduled 轮询降频为每轮只用一个轮换账号探测（手动刷新保持全量），任一账号读取成功即自动恢复；不改变任何账号的可用性结论，不自动重启存活的账号服务进程（子进程退出的既有重启逻辑不变）。面板新增主机级降级横幅，附服务端 data/logs/error.log 的脱敏尾部摘要（最多 20 行、仅读尾部 64KB；去除邮箱、token、Authorization、cookie、JWT、公网 IP；文件缺失显示「无」）。
- P2-A：限额通知核验与续跑前的新鲜额度核验改为共享按账号读失败退避（readFailure.nextRetryAt），故障期不再每个 tick 重发三连读；退避期内沿用缓存判定、保留未确认通知。
- P2-C：会话相位标签补齐 initializing（初始化中）与 waiting_permission（等待权限审批，防御性覆盖；0.20.3 公开状态枚举为 initializing/idle/running/error/closed）。相位映射移至 view-state 单一权威并加完整性测试。
- P2-D：移除 quotaAutomation 契约中服务端从不产出的死枚举值 evaluating 及对应客户端文案。

### 测试

- 修正把裸 403 固化为账号锁的 negative_ban / oversize 用例契约；新增 UberProxy 403 HTML 回归夹具（quota 读与 probe 双路径）、结构化账号级 403 仍加锁的正向对照、5xx 携带锁词也不加锁用例。
- 新增主机级状态机进入/恢复/降频/轮换/退避计数测试、脱敏函数与 error.log 尾部读取（缺失/超大/长行）测试、核验读退避放大器回归、子进程崩溃后自动 respawn 回归。

## v0.2.0

### 启动方式迁移（用户可见变化）

- 启动接管从「改写 `~/.paseo/config.json` 的 provider command」改为 Paseo 0.20.3 官方 `agent.open.before` 启动包装（wrap）：仅对内置 `antigravity` 执行器（含 `antigravity/<model>` 变体）返回 `[node, agy-bridge.mjs, dataDir]`，进程以 `[...wrap, command, ...args]` 启动。其他执行器绝不返回 wrap。
- 移除手动「接入会话 / 还原官方启动方式」操作：插件运行时自动接管内置 antigravity 会话；停用本插件即恢复官方直连。
- 一次性、幂等、可回退地清理旧版写入的 bridge 启动覆写：只识别旧版自身写入的完整 bridge 形状（node + runtime/agy-bridge.mjs + 本插件 dataDir + agy + acp），经官方 `config.patch` 还原为覆写尾部保存的原 agy 命令（daemon 即时热生效）；改动前原配置整文件备份到插件数据目录 `config-backups/`。用户自定义命令与其他 provider 设置一律不碰。清理失败只记日志，插件照常启动，旧覆写继续接管会话，巡检会重试清理。
- 不再适配 antigravity-forms / antigravity-forms-provider：会话列表、切号、续跑、通知只针对内置 antigravity。原 forms 会话迁移到内置执行器的工作由主控在升级阶段统一处理（见下方升级顺序）。
- wrap 中的 node 必须是真实 node 可执行文件：桌面版 daemon 以 Electron（ELECTRON_RUN_AS_NODE）运行插件，而 provider 子进程环境会剥离该变量，因此复用 `resolveDefaultNodeExecutable`（优先真实 node.exe 的 execPath，回退 where/PATH/系统路径），绝不把 Electron 二进制放进 wrap。

### 性能与正确性

- P0：非 antigravity 会话的打开钩子零等待立即放行；antigravity 会话等待启动初始化上限 10 秒（低于 daemon 30 秒钩子硬限），超时按「本次未接管」放行并记日志，绝不无限挂起。
- 额度采样改为事件驱动：回合结束（距上次采样超过间隔）、额度类报错、切号选主、手动刷新按需采样；去掉每 5 分钟全账号扫描，后台兜底刷新拉长到 1 小时。
- 对 500 UNAVAILABLE / EMPTY_QUOTA / 限流 / 超时等失败按账号指数退避（60 秒起、翻倍、1 小时封顶），仅约束后台 scheduled 读取；手动、选号、直接读取按需 bypass。同一账号同一时刻仅一个采样在飞（single-flight）。
- 切号决策不依赖过期数据：快路径缓存超龄（>5 分钟）即先实时采样；当前账号读数过期（>3 分钟）时选举返回「待核实」而非切换；目标账号提交前单次新鲜核验保留。
- 修复客户端 `useMemo` 依赖错误：`standbyAccounts` 的依赖含每次渲染都变化的 `now`（Date.now()），memo 永远不命中；改为直接计算。
- 移除过期硬编码模型列表（gemini-4-neon / claude-opus-5-6）：回退选号改为直传规范额度组（`requiredGroupIds`），模型→组解析继续按名称动态匹配。
- bridge 增强：裸可执行名按 PATH/PATHEXT 解析（防御性兜底，0.20.3 daemon 实际下发已解析绝对路径）；Windows `.cmd`/`.bat` 启动镜像官方 `cmd.exe /d /s /c` 转义方言；检测到 wrap 与旧覆写叠加的嵌套 bridge 调用时立即给出清晰报错。

### 通知

- 额度耗尽、自动切号结果（成功/待恢复）、所有账号不可用改用官方 `server.notifications.send`：稳定 key、episode 级防重复（60 秒 daemon 去重之上）、邮箱脱敏、点击跳转账号中心屏幕。本插件从不读取推送 token（核实旧版亦无此行为）。

### 依赖与契约

- `@getpaseo/plugin` 与 `@getpaseo/client` 升至 0.20.3（精确版本声明方式不变）；`requirements.paseo` 提高到 `>=0.20.3`。
- `accounts.control` 契约移除 `activate` / `deactivate` 动作；快照 `runtimeManaged` 语义改为「启动接管是否生效」（wrap 生效或旧覆写尚未清理）。

### 升级顺序（重要，主控阶段 C 执行）

1. 升级本插件到 v0.2.0。插件启动时自动经官方配置接口还原旧 bridge 覆写（热生效，无需重启即对新开会话生效）。
2. 在 Paseo 中启用内置 `antigravity` 执行器。注意：公司-pc 现状是 `agents.providers.antigravity.enabled: false`、实际启用的是 antigravity-forms；不启用内置执行器则其会话无法打开（恢复会话会报 Provider not available）。
3. 将原 antigravity-forms 会话迁移到内置 antigravity（或归档），随后停用/卸载 antigravity-forms-provider。迁移完成前，forms 会话若仍经旧 bridge 运行，切号时其 bridge 会被一并关闭且不在本插件恢复范围内；若 forms 以官方直连运行，其 agy 进程会被切号的外部进程守卫视为外部进程而暂缓切号。
4. 重启 Paseo daemon，使全部会话以新 wrap 链路重开（推荐）。不重启时：新开会话已走 wrap，清理前已打开的会话保持原链路直到下次重开。
5. 仅重启 daemon 不会清除已落盘的旧覆写——清理由插件通过官方 `config.patch` 完成；备份可在插件数据目录 `config-backups/` 找到用于回退。

## v0.1.8 及更早

见 Git 标签与发布提交（v0.1.1–v0.1.8）。
