# MultiHarness for Mobile

面向 **移动端优先（Web / PWA）** 的跨网络多电脑聚合、多智能体协作指挥台。参考 [jazzenchen/agent-hud-open](https://github.com/jazzenchen/agent-hud-open) 的跨 Harness HUD 与会话隔离设计，并可无缝桥接复用开源项目 [harness-remote](https://github.com/giuliastro/harness-remote) 暴露的原生 Agent 网关。

## 核心能力

- **跨网络多电脑聚合（Hub / Hub-Only VPS 中继 + Spoke 出站）**：
  - 既可以在局域网 / Tailscale 本机直接启 Hub；
  - 也可以在轻量 VPS 上以 `--mode hub-only` 运行纯中继 Hub，家里电脑、公司电脑、云主机各自以 `--hub wss://...` 出站连接，手机只需访问一个入口即可统管全部电脑。
- **双轨 Harness 接入（直连 CLI + 复用 `harness-remote`）**：
  - 原生适配 **DeepSeek Harness (`dsh`)**、**Codex CLI (`codex`)**、**Gemini CLI (`gemini`)** 与内置 **Simulator**；
  - 支持通过 `--harness-remote` 桥接本机运行的 `harness-remote` 网关，直接复用其 DeepSeek ACP / Codex / Claude / OpenCode 等能力，并把权限审批统一汇入手机端。
- **跨电脑轻量多智能体协作（Mailbox + ≤1MB Artifact）**：
  - 不需要共享硬盘或全量同步代码库，跨电脑 Agent 通过 **Mailbox + 结构化摘要 + Diff + 轻量 Artifact（≤1MB/个，最多 5 个）** 进行低文件密度的精准协作。
  - 内置 **Planner → Coder → Reviewer** 跨机工作流编排，支持在手机端对交接节点进行一键审批放行。
- **移动端优先 Web / PWA + `node:sqlite` 持久化**：
  - 零原生 C++ 编译依赖（基于 Node.js 24 内置 `node:sqlite`），断网重连可回放完整事件流与 Token 账本。

## 环境要求

- **Node.js >= 24.0.0**（使用内置 `node:sqlite`）
- 可选：`codex`、`@deepseek-ai/dsh`（`dsh`）、`gemini`，或本机运行中的 `harness-remote`

## 快速开始

```bash
# 1. 安装依赖
npm install

# 2. 编译协议层、Daemon 与 Mobile PWA
npm run build

# 3. 启动本地 Hub 模式（内置 PWA 托管）
npm start
```

打开终端打印的 `http://<本机IP>:4310/?token=...` 即可在手机浏览器自动配对，并通过“添加到主屏幕”安装为 PWA。

## 典型组网方式

### 1. 公网 VPS 跨网聚合模式（推荐跨外网使用）

在公网 VPS 上启动纯中继 Hub（建议配合 Caddy / Nginx 反代 TLS 提供 `https://` 与 `wss://`）：

```bash
node packages/daemon/dist/index.js --mode hub-only --port 4310 --token <你的强密钥>
```

在家里电脑 / 公司电脑 / 云服务器上以 Spoke 模式接入：

```bash
node packages/daemon/dist/index.js \
  --hub wss://<你的VPS域名>/ws/daemon \
  --token <你的强密钥> \
  --name home-pc
```

### 2. 复用本机 `harness-remote` 网关

如果这台电脑已经启动了 `npx harness-remote`（例如监听 `http://127.0.0.1:4097`），只需在启动 Daemon（Hub 或 Spoke）时加上：

```bash
node packages/daemon/dist/index.js \
  --hub ws://<HUB_IP>:4310/ws/daemon \
  --token <你的强密钥> \
  --name office-pc \
  --harness-remote http://127.0.0.1:4097 \
  --hr-user harness \
  --hr-pass <harness-remote密码>
```

连接成功后，手机端即可在创建会话或三机协同编排时直接选择 `Harness Remote Bridge` 及其内部发现的所有 Agent。

## 开发与测试

```bash
npm run dev      # 启动开发模式 Daemon
npm run dev:web  # 启动 Vite 前端热更新
npm test         # 运行适配器与多机跨网协作集成测试
```

架构详情见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。
