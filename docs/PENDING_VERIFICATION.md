# MultiHarness 待复验与未尽事项清单

本文档记录 `feat/multiharness-delivery` 分支合入后的当前实现状态、已完成的隔离/实机验证范围，以及仍待原团队在真实设备、账号与网络环境下完成复验的事项。

> **安全说明**：本分支中所有新增高风险功能开关（`orcaReadOnly`、`nativeObserve`、`orcaPlugin`、`orcaDrafts`、`orcaDirectSend`、`desktopUserSession`）默认保持 `false`；`orcaDirectSend` 在实测满足三项准入门槛前保持禁用。

---

## 1. 当前交付状态总览

- **已完成实现与模拟验收（`SIM_PASS`）**：
  - 全库完成 `A1–A2`、`B1–B5`、`C1–C2`、`D1–D2`、`E1–E3` 功能开发与界面集成，零新增第三方依赖（`package-lock.json` 与原基线一致，无原生 `node-gyp` 依赖）。
  - **macOS 隔离验证**（Node `v24.24.0`）：`npm run build` 0 错误；`npm test` **78/78 通过**（含 `antigravityCli.test.ts` 7 项，新增真实 Desktop `transcript.jsonl` 解析、重启授权恢复与助理只读上下文门禁）；`npm run test:sim` **20/20 通过**（覆盖 `S01–S16`、`T1–T9`、`R1–R5`）；`npm run pack:spoke` 成功。
  - **Windows 10 原生验证**（Node `v24.15.0`、Git `2.54.0.windows.1`）：`npm ci`、`npm run build`、**`npm test` 77/77 原生通过**（已修复 `jobs.test.ts` 第 1 用例与 `antigravityCli.test.ts` 第 5 项的 Windows `t.after` FIFO 清理顺序）、**`npm run test:sim` 20/20 原生通过**、`npm run pack:spoke` 通过；实机 `nvidia-smi` `probeGpu()` 识别 GPU 并正确返回 `gpu_ready` / 覆写 `gpu_busy`。
  - **已完成的受控实机/外设检查**：
    - Mac 真实 Antigravity CLI **`agy 1.6.1`**（已卸载临时安装的 `@google/gemini-cli`）：验证 `AntigravityCliAdapter.detect()`（共享本地 Antigravity 登录态，`available: true`；空 `HOME` 隔离返回 `available: false`）、`discoverAntigravityModels()`（返回 23 个模型）、`agy acp` `initialize`（52–68ms）/`session/list`（首次云端 OAuth/配额/实验 RPC 耗时约 4–11s，网络波动偶发超 30s）/`session/new`，以及只读后台 `stream-json` 回合（`--sandbox --disable-slash-commands --no-server`，`permission_mode: request-review`，返回 `OK`、含 `conversation_id` 与 token 用量、零 stderr 告警）；同时确保 `antigravity_cli` 与 `antigravity_desktop` 严格隔离，拦截 `-32002`。
    - Windows 真实 Antigravity CLI **`agy.exe 1.5.30`**：验证 `AntigravityCliAdapter.detect()`（`available: true`、`binaryIsExe: true`）、`NativeAgent.initialize()`（`agy acp` `OK`），并捕获修复 `discoverAntigravityModels()` 在 Windows 清理临时目录时的 `EBUSY` 异常（增加 `maxRetries: 10, retryDelay: 100` 与 `.catch(() => {})`，复测零异常退出，旧版 `1.5.30` 优雅返回 `[]`）。
    - Mac 真实无头 `orca serve`（`1.4.307`）客户端解析与停机降级（`{ id, ok, result, _meta }` 封套、`not_running`/`reachable: false`）；补充真实 Orca 1.4.307 插件运行时入口 `apps/orca-plugin/src/{orca-runtime.d,orca-worker,orca-panel}.ts` 后，`orca plugin validate --json`（`valid: true`、0 警告）与 `orca plugin check --json`（`ok: true`、渲染 11 个声明式 UI 元素、0 问题 0 警告）均通过；且从真实 Orca 1.4.307 `orca plugin types` 生成的 Host API 1.10 契约确认 `terminal.sendText` 仅返回 `accepted`、`agent.launch` 无终态关联、`agent.tool.before` 对非 Claude 代理与 SSH/WSL 不阻断（佐证 `E2` `orcaDirectSend` 保持默认关闭）。
    - Mac 旧版 Gemini CLI `0.73.0` OAuth 隔离验证（隔离环境下判定 `not_logged_in`）。
    - Mac 与 Windows 双方 `@agentclientprotocol/codex-acp` 本地 `initialize` + `session/list`（`codex-cli 0.177.4` / `0.169.0`）、Windows `resolveExecutable` 优先选用 `codex.cmd` 并跳过 `.ps1`。
    - Mac 真实 `dsh`（`0.2.2-rc.5`）本地模型发现（3 个模型）与免费只读本地回合。
    - Mac 隔离 Hub 实测 `scripts/antigravity-hook-receiver.mjs` HTTP 投递、`lastUserInput` 脱敏丢弃、未授权读取拦截（400）、授权后 JSONL 增量读取与符号链接越界拒绝（400）。
    - Mac ↔ Windows 真机 Spoke 局域网/SSH 反向隧道握手（`protocolVersion: 2`、双向 HMAC）、Windows Git 工作树生命周期、Mac → Windows 选定补丁应用至专用工作树及 CPU `dual-lr-mlp` 双学习率训练（`comparable: true`）。

---

## 2. 待原团队真机复验清单（按优先级）

### P0 · 云端 Codex 回合与真实 Codex Desktop 并发锁（`T3–T9`、`R2`）

- **未尽原因**：实机 `codex exec`（`0.177.4`）已可连通 ChatGPT 后端并启动回合（`thread.started`/`turn.started`），但当前账号触发 ChatGPT Codex 配额上限（`You’ve hit your usage limit`），且未连接真实 Codex Desktop GUI 并发写入测试。
- **复验步骤**：
  1. 在专用测试项目启用 `nativeObserve`，并确保 OpenAI API 网络连通。
  2. 在真实 Codex Desktop 发送 `A`，在 Web 端验证自动发现、只读跟随、零抢锁及更新延迟目标（新会话发现 `< 20s`、事件正文 `< 2s`、快照 `< 8s`）。
  3. 原端持锁期间在 Web 写草稿，切换标签验证草稿保留；原端释放后在 Web 接管（校验 `leaseToken`/`leaseEpoch`）并发 `B`，交还原端后再发 `C`，核对三轮各展示一次且外部线程 ID 不变。
  4. 测试完成后重启 Codex Desktop，检查 `--ephemeral` 后台任务是否产生外部历史留痕（`R2`）。

### P0 · 真实 Antigravity Desktop GUI Hooks 联调（`A2`、`S14`）

- **未尽原因**：已验证 `scripts/antigravity-hook-receiver.mjs` 对隔离 Hub 的真实 HTTP 投递与路径越界拒绝，但尚未由真实 Antigravity Desktop GUI 触发 Hook。
- **复验步骤**：
  1. 参考 `docs/examples/antigravity-hooks.config.example.json` 在单个隔离测试项目配置本地 Hook 接收器。
  2. 在 Antigravity Desktop 触发真实对话回合，确认只落盘白名单元数据（`lastUserInput` 必须丢弃）。
  3. 对单线程授予只读权限后核对生产环境 `transcriptPath` JSONL 格式与增量更新粒度，确认 `agy -32002` 及导入副本不混入原线程。

### P1 · 真实 `harness-remote` 网关与可选 Gemini CLI OAuth（`A1`）

- **未尽原因**：本机已卸载临时安装的 `@google/gemini-cli` 并切换为主用 Antigravity CLI（`agy 1.6.1`，已完成实机 `detect`/`models`/`acp`/只读 `stream-json` 验证）；真实 `harness-remote` 网关与（如仍需使用）已登录 Gemini CLI OAuth 账号尚未实机联调。
- **复验步骤**：
  1. 如需同时启用 Gemini CLI，在隔离测试配置中使用 `gemini-login.command` 完成登录，验证项目索引、恢复与多账号目录隔离。
  2. 连接真实 `harness-remote` 网关，验证项目/会话发现、按需历史导入以及 SSE 中断后自动降级轮询。

### P1 · 真实 `uu.command` 端口转发切换对账（`D2`、`S08`）

- **未尽原因**：已通过真机局域网直连、SSH 反向隧道及可切断 TCP 回环代理验证 LAN → 备用链路切换，但未实际运行 `uu.command`（`2222` / `14310`）端口映射切换。
- **复验步骤**：
  1. 使用 `npm run pack:spoke` 更新 Windows Spoke 运行包（确保 `protocolVersion: 2`）。
  2. 在任务或实验运行中途断开直连 LAN，验证经 `uu.command` 自动重连后的幂等对账与不重复执行。

### P2 · 真实 Orca Desktop GUI 插件右栏实机窗口交互（`C1–C2`、`E2`）

- **未尽原因**：无头 `orca serve`、`orca plugin validate`（`valid: true`、0 警告）及 `orca plugin check`（`ok: true`、渲染 11 个声明式组件、0 问题 0 警告）均已通过，且已通过真实 Orca 1.4.307 Host API 1.10 契约核实 `terminal.sendText` 仅返回 `accepted`、`agent.launch` 无终态关联、`agent.tool.before` 对非 Claude 代理与 SSH/WSL 不阻断；但带界面的真实 Orca Desktop GUI 窗口交互尚未实机执行，`orcaDirectSend` 保持默认关闭。
- **复验步骤**：
  1. 在隔离项目中依次开启 `orcaReadOnly`、`orcaPlugin`（自动开启 `desktopUserSession`）与 `orcaDrafts`。
  2. 在 Orca Desktop 1.4.307+ 加载 `apps/orca-plugin`，验证一次性配对、只读侧栏上下文、工作树忙碌保护与草稿跳转 Web。
  3. 仅当目标 Orca 版本与 Agent 同时满足（1）stdin 传 prompt、（2）高风险工具审批可阻止、（3）请求与最终结果可靠关联三项实测证据时，才可评估开启 `orcaDirectSend`；否则保持默认禁用。

### P2 · Windows 真实 CUDA/PyTorch 训练内核（`E3`）

- **未尽原因**：Windows 原生全套回归（`npm ci`、`npm run build`、`npm test` **77/77**、`npm run test:sim` **20/20**、`npm run pack:spoke`）、`nvidia-smi` `probeGpu()` 状态探测、CPU `dual-lr-mlp` 真实计算与 `agy.exe 1.5.30` 适配验证均已通过；仅因测试机未安装 `torch`/CUDA，真实 GPU 核函数训练待复验。
- **复验步骤**：
  1. 在配置好 PyTorch/CUDA 环境的 Windows 主机上验证实际 GPU 核函数训练指标与显存监控。

---

## 3. 分阶段启用与回退说明

- **推荐启用顺序**：先在单个隔离项目启用 `nativeObserve`，确认观察与同线程交接正常后再启用 `orcaReadOnly` / `orcaPlugin` / `orcaDrafts`；`orcaDirectSend` 保持默认关闭。
- **安全回退**：数据库迁移（`PRAGMA user_version = 2`）仅新增 8 张表，不修改原有 13 张表。回退时通过 `POST /api/features` 关闭对应开关（关闭 `orcaPlugin` 会自动撤销所有 `orca_worker` 令牌，关闭 `nativeObserve` 会回收全部观察流），再切回上一版本构建即可，切勿删除数据库或原生会话文件。
