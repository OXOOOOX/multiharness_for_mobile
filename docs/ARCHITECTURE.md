# MultiHarness for Mobile 架构设计

> 面向移动端优先的多端互联、多智能体协作指挥台（Mobile-First Multi-Agent Command Center），参考 [jazzenchen/agent-hud-open](https://github.com/jazzenchen/agent-hud-open) 的跨 Harness 监控、会话隔离与人机审批理念，并兼容复用开源项目 [harness-remote](https://github.com/giuliastro/harness-remote) 的多 Agent 本地网关能力。

---

## 1. 设计目标与定位

| 维度 | `agent-hud-open` | `harness-remote` | `multiharness_for_mobile` |
| :--- | :--- | :--- | :--- |
| **第一入口** | 桌面端 HUD + 伴侣 | 桌面 / Android / Web（局域网直连每台机器） | **手机 Web / PWA 统一指挥台** |
| **跨网拓扑** | 本地 Daemon | 客户端直连单机网关 | **Hub / Hub-Only VPS 中继 + 多 PC Spoke 出站互联** |
| **Harness 接入** | 25+ Agent | 原生 ACP（10+ Agent，含 DeepSeek / Codex / Claude） | **直连 CLI（DeepSeek / Codex / Gemini）+ 桥接 `harness-remote` 网关** |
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

## 4. 双轨 Harness 接入（直连 CLI + 复用 `harness-remote`）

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
