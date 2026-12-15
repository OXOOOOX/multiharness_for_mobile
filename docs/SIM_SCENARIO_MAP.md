# MultiHarness 模拟验收场景映射 (`npm run test:sim`)

本表对应 [SIMULATION.md](../../SIMULATION.md)、[PLAN.md](../../PLAN.md) 与 [ORCA_ENGINEERING.md](./ORCA_ENGINEERING.md) 中的 `S01–S16`、`T1–T9` 与 `R1–R5`。所有场景均在隔离临时目录、独立随机回环端口及可控模拟替身下离线运行，不访问真实账号、真实设备或日用配置。

| 场景编号 | 覆盖工单 / 用例 | 测试文件 | 核心断言摘要 |
| --- | --- | --- | --- |
| S01 | A1, T1, T2 | `packages/daemon/test/sim/s01-capabilities.test.ts` | Codex 可订阅/仅快照/仅索引、Antigravity App 与 CLI 分离、Gemini CLI 需登录、dsh 本地模型离线、网关 SSE 中断、Orca 缺席/版本不兼容/超限输出；回放零 load/resume/send |
| S02 | B1, B2 | `packages/daemon/test/sim/s02-isolation.test.ts` | 两台机、两账号、同名项目与分支、同外部 ID 严格隔离；替换工作树实例后旧映射失效；脏树与 Orca 忙碌阻断切分支/移除；未授权目录零读取 |
| S03 | B3, T7 | `packages/daemon/test/sim/s03-autoscan.test.ts` | Orca 与 Bot 关闭下自动扫描；订阅初始化与分页并发合并 `_session/list/changes`；跨过 15 分钟 TTL 自动重发现；短暂空页不删记录；隐藏后台子任务不回流 |
| S04 | B3, T6, T8 | `packages/daemon/test/sim/s04-locked-observe.test.ts` | 原端 Desktop 持锁下发送两条相同正文并获不同回复；重复、修订、乱序、游标过期与快照截断；零抢锁、零后台发送；状态事件不冒充正文 |
| S05 | B3, T8 | `packages/daemon/test/sim/s05-late-and-revoke.test.ts` | 从 A 切到 B 后收到 A 的迟到消息；未订阅第二浏览器；暂停与撤权；在 B、第二浏览器、公共快照、SQLite/日志、Bot 与模型输入中检索合成金丝雀标记均为 0；reader 回收 |
| S06 | B4, T3–T5, T9 | `packages/daemon/test/sim/s06-roundtrip.test.ts` | Codex 替身原端写 A → 占用拒接管保留草稿 → 停写后接管审批发 B → 交还并原端写 C；同线程 ID 不变，A/B/C 各一次；并发标签抢写旧凭据失效；定位失败不新建；反向创建隔离 |
| S07 | D1, R1–R4 | `packages/daemon/test/sim/s07-routing.test.ts` | 自动路由、用户显式覆盖优先、强制后台写文件冲突阻断、泄露历史标记核查、后台转原生草稿取消零创建与确认最多一条 |
| S08 | D2 | `packages/daemon/test/sim/s08-idempotency-recovery.test.ts` | 审批后改模型/目录/内容/提交使旧批准失效；拒绝/过期/重复请求零重复执行；可切断回环代理模拟 LAN↔UU 断线与重连对账；旧版 Spoke 协议拒绝降级 |
| S09 | C1, C2 | `packages/daemon/test/sim/s09-orca-plugin.test.ts` | `apps/orca-plugin` Worker + Panel + MockHost 对接真实 Hub：旧 API 版本降级、Worker 重启恢复、错误 Origin/过期票据/跨项目/Worker 令牌越权访问 `/api/snapshot` 或审批均拒绝；关闭插件仍独立运行 |
| S10 | E1, R5 | `packages/daemon/test/sim/s10-subtasks.test.ts` | 一主 ACP + 两后台只读子任务；子任务不继承写权也不污染主列表；部分失败保留其余结果；请求工具阻断并提出新原生计划；循环依赖/6 附件/超 1 MiB 附件拒绝；回写另批 |
| S11 | E2 | `packages/daemon/test/sim/s11-orca-direct-gate.test.ts` | 默认关闭；argv 传参、无法阻止的高风险钩子、仅 `accepted` 回执以及 `late`/`shared`/`refused` 结果均拒绝开放直发并保留人工定位 |
| S12 | E3 | `packages/daemon/test/sim/s12-dual-lr.test.ts` | `mac-sim` Hub + `bbk-sim` Spoke 双进程真实 CPU MLP 双学习率实验；断网重连不二次启动；漂移/取消/超时/GPU 不可用不可比；数据集与权重留本机且不回传 |
| S13 | Web / B2–E3 | `packages/daemon/test/sim/s13-web-state.test.ts` + 浏览器交互验证 | Web 控制台多项目状态、模型与 Thinking、建议、审批、Diff、任务详情、断线恢复、功能开关回退重启与旧数据兼容 |
| S14 | A2 | `packages/daemon/test/sim/s14-antigravity.test.ts` | 官方 Hooks 合成事件、`lastUserInput` 丢弃、授权/未授权 transcript、半行/轮转/越界路径、`agy -32002` 与导入副本隔离、禁止伪写原线程 |
| S15 | D1, E1, R2 | `packages/daemon/test/sim/s15-plan-approval-trace.test.ts` | 一次批准两个范围内只读并行子任务；首次外部留痕提醒、同配置不重复、切账号/模型/新配置重提；加材料/写文件/撤回阻止；严格无痕缺证据阻断 |
| S16 | B5 | `packages/daemon/test/sim/s16-patch-transfer.test.ts` | 两个真实临时 Git 仓库；过滤禁传文件；单选部分文件；取消零传输；确认后仅在 `bbk-sim` 专用工作树出现选定改动；冲突/超限/基线漂移/断线重投不二次应用 |
