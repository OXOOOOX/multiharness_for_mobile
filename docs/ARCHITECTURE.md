# MultiHarness 架构设计

## 桌面助理与执行节点

`npm run desktop` 在既有 Hub 上启用本机控制台。桌面 REST 与客户端 WebSocket 只接受来自本机的请求，并检查 Host 和 Origin。设备通道独立校验配对凭据。Spoke 主动连接，局域网明文 WebSocket 适用于受信网络。

桌面版提供两条设备路径。直连时 bbk 访问 Mac 的 `4310/ws/daemon`。异地时，UU 将 Mac 本地的 2222 映射到 bbk 的 SSH 端口 22，`uu.command` 借此建立反向隧道。bbk 连接本机的 14310，流量经 SSH 到达 Mac 的 4311。4311 只监听回环地址，拒绝 REST 和 `/ws/client`，避免将隧道流量误判为本机用户。

设置 `--fallback-hub` 后，Spoke 先尝试主地址，再交替重试。两端每次握手各生成一个随机数，用配对凭据计算区分角色的 HMAC-SHA256。Spoke 验证 Hub 的响应后才发送注册信息，Hub 核对注册证明后才接收设备。这个过程不加密直连消息。心跳断开时，已启动的任务由原执行机继续处理。

- `POST /api/jobs` 接受 `{requestId, assistant, goal, threadId?, mode?, cwd?, model?, thinking?}` 并返回 `{job}`。同一请求 ID 和相同参数重试返回原任务。后续消息使用首条任务的 `threadId`。助理可以直接答复、选择已登记的单轮训练或向在线 Agent 委派任务。
- 每次派工通过 `POST /api/approvals/:id/resolve` 决定。批准后 Hub 仅向目标发送该步的固定入口或文本请求，执行节点按任务 ID 在 SQLite 原子登记，再启动进程。结果按原主机、任务和计划核验。重连仅查询既有执行记录。
- `GET /api/jobs`、`GET /api/jobs/:id` 和 `/ws/client` 的 `job_update` 提供查询和订阅。主控侧 `assistant_jobs` 保存对话、审批引用和日志，执行侧 `executions` 保存本机执行状态。两者独立于通用 CLI 会话。
- 原有三阶段协作允许每个角色提供目标机上的 `cwd`。目标路径缺失或隔离工作区创建失败时停止，长时间等待只更新状态。服务重启后已失去执行上下文的旧流水线和审批会失效。

### 项目、工作区和建议

- 项目索引使用设备 ID 和规范化目录定位。Windows 盘符路径忽略大小写及斜杠方向。执行机通过 Git 确认主目录与各工作树，前端用工作树路径定位会话。跨机或跨仓库关联必须显式保存。Hub 的 `project_groups` 表保存名称、成员和版本，`POST /api/project-groups` 处理保存与解除，通过快照和 `project_groups` 帧同步。目录关联不授予文件权限。
- 原生和网关的 `projects` 请求只返回目录提示，且不会授予会话访问权。Codex 与 DeepSeek 走不限定目录的 ACP 列表，Gemini 读取用户的项目索引。网关通过 `POST /api/bridge-sessions` 查询可用元数据。用户切换项目后按实际目录和来源请求 `list`，精确匹配设备、目录、Agent 和外部 ID。网关首次 `open` 校验最近列出的 ID 再导入有限历史。导入记录与原生预览采用不同存储方式，网关历史会写入事件表。
- `POST /api/project` 在目标设备执行 `inspect`、`create`、`switch`、`diff`、`remove`。同一仓库串行修改。执行机核对真实路径、工作区归属、锁定状态和活跃会话。服务创建的工作树通过 Git 指针文件的设备、文件编号和创建时间绑定，移除后保留分支。Git 只操作目标机已有引用。外部客户端的运行状态需用户另行确认。
- `POST /api/suggest` 复用 Hub 助理的模型校验与只读执行器，在临时目录根据受限元数据生成最多三条纯文本。通过 `POST /api/saved-suggestions` 保存或取消书签，SQLite 与 `saved_suggestions` 帧同步。建议内容不会被解析成执行计划。用户可以在新助理对话草稿中编辑后另行提交。
- 以上新接口要求配对或桌面模式本机授权。`hub-only` 可转发项目与会话请求，模型建议需要具备助理的主控机。

### 项目 Bot 的调度与记忆

- 启用认证的 Hub 接受 `POST /api/bots`，支持保存、删除、暂停、恢复、手动巡视和建议反馈。授权客户端通过快照和 `bots` 帧接收更新。Hub 最多保存 24 个 Bot。Spoke 只响应已有的工作区和会话查询，`hub-only` 支持规则巡视。
- `ProjectBots` 将配置、用户填写的长期记忆、下次执行时间、最近 12 次巡视、48 条建议及状态和项目指纹写到 SQLite 的 `project_bots` 表。配置操作核对版本，模型返回时重新合并并发反馈。暂停或删除会取消进行中的请求并丢弃迟到的结果。
- 调度器启动时检查到期时间，之后每 10 秒检查一次。整个 Hub 同时最多运行一次巡视。恢复后每个到期 Bot 最多补跑一次。重启时仍标记为执行中的巡视会记为中断，避免重放可能已计费的请求。
- `observeProject` 最多并发执行 3 个只读请求。按 Bot 明确指定的设备和目录执行 `inspect`，核对真实目录后，再对每个工作区最多 8 个来源执行 `list`，每个来源只取首页前 24 条。合并控制台记录时使用与前端一致的会话键。离线、目录不匹配和部分来源失败会记入提示。
- 定时巡视根据工作区、分支、HEAD、改动标记、会话身份、标题、Agent 和状态计算指纹。心跳、时间戳和用量不会触发重复分析。手动巡视跳过指纹判断。模型失败时保留规则建议，下次可重试。
- `suggestForBot` 通过只读助理处理最多 12 条会话摘要、分支名和改动标记、Bot 设置和最近 12 条建议与反馈。传给模型的字段不含会话 ID、目录字段、对话正文或文件内容。模型只能返回最多 3 条纯文本建议。缩小范围时清除已移除目录的规则建议和所有可能包含跨目录内容的模型建议。用户填写的记忆与单独收藏的书签仍保留。交给助理只生成草稿，实际委派沿用审批流程。

### 原生会话与后台任务

1. `mode` 可选 `auto`、`native` 或 `background`。自动模式由助理提议处理方式。Hub 在审批前核对设备、Agent 和执行方式。原生任务使用用户指定的目录或目标机的 `nativeCwd`。模型不能提供命令行、工作目录、会话 ID 或额外参数。
2. 后台文字请求使用临时工作目录和各 CLI 的只读配置。任务结束后删除该目录。使用 Gemini 登录凭据时，CLI 可能仍在自身配置目录下保留独立项目的记录。转为原生会话时，控制台生成可编辑的首条消息，用户重新确认后才将内容发往目标机。
3. `POST /api/native` 以 `hostId`、`harness`、`cwd` 指定执行环境。执行机解析项目真实路径并检查 `--root`。按项目执行 `list` 后，未关联的外部 ID 只可在本机相同 Agent 和目录内用于 `preview` 或 `takeover`，有效期 15 分钟。既有关联按数据库记录核对。历史回放只返回给请求方。
4. `create` 使用 `requestId` 去重。直接新建与继续对话均须逐轮审批。已获批准的助理委派沿用派工审批。专用 ACP 进程通过标准输入输出交换 JSON-RPC 消息，接到工具权限请求时由 `ApprovalGate` 单独处理，只允许本次授权。Codex 使用 `workspace-write`，核对适配器返回的模式，工作区内的写入可在轮次授权范围内直接执行。
5. `takeover` 成功后会话为 `managed`，原客户端报告占用时为 `busy`。可用 `refresh` 查询已加载的记录。空闲时执行 `release`，关闭专用进程并切换至 `readonly`。退出或断线后先核对状态，无自动重发。原生客户端的可见性和历史回放取决于客户端能力。

---

## 1. 设计目标与定位

| 维度 | `agent-hud-open` | `harness-remote` | `multiharness_for_mobile` |
| :--- | :--- | :--- | :--- |
| **第一入口** | 桌面端 HUD + 伴侣 | 桌面 / Android / Web（局域网直连每台机器） | **Mac 本机 Web 控制台，保留 PWA 兼容模式** |
| **跨网拓扑** | 本地 Daemon | 客户端直连单机网关 | **Hub / Hub-Only VPS 中继 + 多 PC Spoke 出站互联** |
| **Harness 接入** | 25+ Agent | 原生 ACP（10+ Agent，含 DeepSeek / Codex / Claude） | **原生 ACP、CLI 和 `harness-remote` 网关** |
| **跨机协作** | 同机 Mailbox | 同仓库跨机手递手接力 | **低文件密度跨机 Mailbox + ≤1MB Artifact 交付物 + 3 阶段编排** |

---

## 2. 网络聚合拓扑（LAN / Tailscale / 公网 VPS 中继）

```
+-------------------------------------------------------------------+
|                   Mobile Web / PWA (React + Vite)                 |
|  Sessions | Approvals | Cross-PC Collab & Artifacts | Token HUD   |
+-----------------------------+-------------------------------------+
                              | HTTPS / WSS (?token=...)
                              v
+-------------------------------------------------------------------+
|        Central Hub (hub 或 hub-only 轻量 VPS 中继模式)              |
|  - HTTP REST & Static PWA Server                                  |
|  - /ws/client (Mobile PWA 实时事件流 & RPC)                        |
|  - /ws/daemon (各地电脑 Spoke 出站接入通道)                         |
|  - SQLite Ledger (node:sqlite) / MailboxRouter / Orchestrator     |
+--------+--------------------+---------------------+---------------+
         |                    |                     |
         | WSS 出站建连         | WSS 出站建连          | WSS 出站建连
         v                    v                     v
  [家里开发机 Spoke]      [公司开发机 Spoke]     [云端构建机 Spoke]
  - 直连 CLI (Codex/      - 桥接 harness-remote  - Gemini CLI /
    DeepSeek/Gemini)        (复用 Claude/DSH/...)   Codex CLI
```

1. **`hub` 模式（默认）**：适合局域网 / Tailscale，主机同时跑 Hub 服务和本地 Agent。
2. **`hub-only` 模式（VPS / 云中继）**：部署在公网可达的轻量 VPS 上，不启动本地 CLI，专门聚合家里、公司、云服务器上的多台 Spoke 电脑，并为手机提供单一 HTTPS/WSS 入口。
3. **`spoke` 模式（各地电脑出站连接）**：任何 NAT 后的电脑只需执行 `--hub wss://<vps-hub>/ws/daemon --token <token>` 主动连出，即可被手机统一调度。

---

## 3. 强身份隔离模型（借鉴 `agent-hud-open`）

每个 Agent 会话拥有全局唯一地址 `AgentAddress`：

```ts
export interface AgentAddress {
  hostId: string;       // 例如 "home-pc-a1b2"
  harness: HarnessKind; // "deepseek" | "codex" | "gemini" | "harness_remote" | "simulator"
  sessionId: string;
}
```

所有流式事件、权限审批与跨机 Mailbox 均严格绑定 `(hostId, harness, sessionId)`，避免多电脑并发执行时出现消息串台或审批错位。

---

## 4. Harness 接入

原生会话由 `NativeSessions` 管理。Codex 经 `@agentclientprotocol/codex-acp` 调用执行机上的 CLI。Gemini 用 `gemini --acp` 通信，通过 `--list-sessions` 获取完整会话 ID。DeepSeek 的 `dsh acp` 有独立模型配置，使用本地模型时会临时覆盖这条配置，禁用内置云端提供方，发送前核对模型。服务退出会释放持有的原生进程。

1. **直连 CLI 适配器**
   * **Codex CLI (`codex`)**：`codex exec --json -C <cwd> -` 及 `resume`，通过 `stdin` 传 Prompt，解析 JSONL 事件与 Token 用量。
   * **DeepSeek Harness (`deepseek` / `dsh`)**：调用 `dsh headless --json`（支持 `DSH_BIN` / `DSH_HEADLESS_ARGS`）。
   * **Gemini CLI (`gemini`)**：调用 `gemini --output-format stream-json` 及 `--resume`。
   * **Simulator (`simulator`)**：内置安全仿真演示模式，可离线体验流式输出、Diff、审批门与跨机协作。
2. **桥接 `harness-remote`（`harness_remote`）**
   * 启动参数 `--harness-remote http://127.0.0.1:4097 --hr-user <user> --hr-pass <pass>`。
   * 通过 `GET /v1/machine` 自动发现本地 `harness-remote` 暴露的所有原生 ACP Agent（如 `deepseek`、`codex`、`claude`、`opencode2`、`antigravity` 等）。
   * 通过 `/v1/agents/:agentId/session`、`prompt_async`、`session/status`、`message` 和 `permission` 接口进行会话复用，并将 `harness-remote` 拦截的工具权限请求实时转发到手机端 `ApprovalGate` 审批。

---

## 5. 跨电脑轻量协作（Mailbox + ≤1MB Artifact）

针对**文件交换不密集的跨电脑协作**（例如：电脑 A 做调研与方案设计 → 电脑 B 写代码与跑测试 → 电脑 C 做代码审查与总结），系统不依赖共享文件系统或全量仓库同步：

* **结构化交接信封（`MailboxMessage`）**：携带文本摘要、Git Diff 片段以及显式的 **`ArtifactAttachment`**（支持 `markdown` / `json` / `patch` / `text` / `log`）。
* **严格体积保护**：单条消息最多 5 个 Artifact，**单个 Artifact 上限 1MB（`1,048,576 B`）**，防止大文件拖垮跨网中继或阻塞手机端加载。
* **多机三阶段编排（`CollabOrchestrator`）**：手机端一键选择各阶段所在电脑（`hostId`）与 Harness（含 `harness_remote` 子 Agent），自动完成 `Planner → Coder → Reviewer` 跨机接力，并支持在阶段交接处插入手机端人工审批门。
