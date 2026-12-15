# MultiHarness

用 Mac 上的 Web 控制台管理本机和 Windows 执行机的 Agent。个人助理可以为项目创建能交还给客户端的 ACP 会话，也能把一次性文字任务交给后台 CLI。Hub 负责对话、派工与审批，Spoke 在执行机本地保存启动记录和结果。

## 桌面模式

在 Mac 上安装 Node.js 24+，从仓库根目录运行以下命令。

```sh
npm ci
npm run build
npm run desktop
```

打开 [本机控制台](http://localhost:4310)。已有构建时也可以双击 `desktop.command`，它会使用 Mac 当前的固定 HTTPS 代理设置。桌面模式只允许本机浏览器访问管理页面、REST 和 `/ws/client`，局域网设备使用带配对凭据的 `/ws/daemon`。初次启动的配对凭据在数据目录 `.multiharness/identity.json` 的 `token` 字段中。

在 Windows 上用同一版本的代码执行 `npm ci` 和 `npm run build`。随后在 PowerShell 中输入 Mac 局域网地址和配对凭据。保持两个进程运行。

```powershell
$hubAddress = Read-Host 'Mac LAN address'
$env:MULTIHARNESS_TOKEN = Read-Host 'Hub pairing token'
$project = Join-Path $env:USERPROFILE 'Documents\MultiHarness'
New-Item -ItemType Directory -Path $project -Force | Out-Null
node packages/daemon/dist/index.js --name bbk --hub "ws://${hubAddress}:4310/ws/daemon" --fallback-hub ws://127.0.0.1:14310/ws/daemon --native-cwd "$project"
```

也可在 Mac 构建后运行 `npm run pack:spoke`，将 `dist/multiharness-spoke.tar.gz` 传给 Windows，在专用服务目录解压。使用上面的步骤，将入口改为 `node dist/index.js`。压缩包只含服务代码、运行依赖和许可文件。执行机需另有 Node.js 24+ 及要使用的 Agent，并以该设备上使用原生客户端的同一用户运行。升级前备份服务目录并保留各自的 `.multiharness`。

### 助理模型与 Thinking

打开“助理”，从输入框下方依次选择客户端、模型、Thinking 和委派方式。模型和思考强度只用于本轮助理的回答与规划。派到其他设备的任务和已打开的 ACP 会话仍按执行端配置运行。任务详情会显示提交时的选择。浏览器按 Hub 和客户端分别记忆偏好，已有对话优先沿用上次的选择。

控制台连接期间，Hub 约每 30 秒自动更新一次模型列表。探测不会发出测试对话。已经选中的模型下线时，控制台会保留选择并提示重新连接或改选。

- Codex 优先读取本机模型目录，缺失时请求 App Server 的 `model/list`。只展示适用于本轮助理的思考档位。
- Gemini CLI 登录后通过 `gemini models --output-format json` 获取模型。Auto 和未确认支持分档的模型沿用客户端默认设置。
- DeepSeek Harness 读取桌面配置或 `DSH_LOCAL_PATCH`，仅检查已配置的本机回环服务。服务提供 `/models` 时核对在线状态。档位取自配置里的 `reasoningEfforts` 并结合服务报告的能力过滤。没有列表接口时保留配置中的模型，实际可用性以运行结果为准。模型图标按模型名识别，支持 Qwen、DeepSeek、Gemma 等。

### 如何选择执行方式

根据任务是否需要项目上下文和后续接手来选择委派方式。

| 方式 | 适合的任务 | 结果在哪里 |
| --- | --- | --- |
| 自动 | 让助理根据目标和设备能力提出方案 | 批准前可核对执行机、Agent、执行方式及任务内容 |
| 原生会话 | 需要操作项目、反复讨论或稍后在原客户端继续的任务 | 目标机的原生会话及控制台“直接会话” |
| 后台 | 一次性摘要、文本比较、解释已提供的日志 | 控制台任务记录。可点“转为原生会话”，编辑首条消息后重新提交审批 |

### 在同一项目中管理多个 Agent

打开「直接会话」。左侧项目来自已连接设备的默认目录、已有控制台会话、手动关联和原生客户端的项目索引。点击项目，控制台并行查询该项目各工作区的会话列表，按更新时间合并原生、CLI 和网关记录。可按设备、来源、状态筛选，或搜索标题、Agent 和分支。顶栏的刷新按钮会重新探测，打开过的会话可以通过标签切换。

- 点击「项目」旁的加号添加目录。要把 Mac 与 bbk 的项目放到一起，在「项目设置 → 关联目录」中选择另一台电脑并填写其绝对路径。项目名与目录关联保存在 Hub。解除关联保留文件和会话。不同设备上的同名目录默认独立，关联后仍各自管理文件和 Git 分支。
- 右栏展示各设备的工作区。点击某个工作区可缩小会话范围，并把它设为新建原生或 CLI 会话的目标。选择「分支管理」可基于 HEAD、本地分支或本地已有的远程跟踪分支创建隔离工作树，也可为一个空闲本地分支建立工作树。并行修改代码时，建议为每个任务单独建一个工作区。
- 「切换分支」在当前目录切换至空闲本地分支，同目录会话的后续操作将使用新分支。切换前先确认外部客户端空闲。未提交改动、控制台活跃任务和已接管会话会阻止切换。只有本服务创建、未锁定且干净的工作树可移除，移除会保留分支。已有会话记录仍指向原目录。
- 「查看差异」展示已跟踪文件相对 HEAD 或所选分支共同祖先的差异，最多 192 KiB。新建工作区、查看差异和切换分支都在目标设备本地运行，无需推送或拉取。
- 右栏「助理建议」根据待审批、失败、等待输入和工作区改动显示提醒。点「生成建议」核对助理与模型后再确认。仅传入项目名、最多 12 条会话的标题、Agent 和状态，以及最多 12 个分支的名称和改动标记。生成时默认勾选「生成后保存到右栏」。书签可保存或取消保存建议，Hub 在刷新或重启后保留已保存项。「交给助理」只填好可编辑的草稿，发送和后续派工仍由你确认。
- 接入 `harness-remote` 后可查看网关提供的项目会话。首次「打开并关联」会把最近 50 条历史的文本部分写入控制台事件记录，每条最多 4,000 字符，已关联记录不会重复导入。接续时沿用原设备和网关 Agent，发送前需审批。

打开原生会话时优先只读预览。先结束原客户端的操作，再点「接管会话」。完成后点「交还客户端」，在执行机上重新打开对应的原生 ID。请避免两边同时写入。客户端是否在侧栏显示记录、何时刷新由客户端决定。

- Codex 使用目标机的 Codex CLI 和随服务提供的 ACP 适配器。支持只读回放的版本可先预览。若客户端占用写入权，控制台会提示稍后再接管。
- Gemini CLI 通过 `--list-sessions` 查找项目记录，接管后才回放可用历史。需在执行机上完成登录。
- DeepSeek Harness 使用 `dsh acp`。仅支持恢复上下文的版本在接管后只显示新增消息。检测到桌面配置或设置了 `DSH_LOCAL_PATCH` 时，服务核对本地地址与所选模型，无法确认时停止派发。

`--native-cwd` 设置执行机的默认项目目录，`--root` 可限制原生会话允许选择的目录。两者也可用 `MULTIHARNESS_NATIVE_CWD` 和 `MULTIHARNESS_NATIVE_ROOT` 设置。目录须已存在。根目录约束原生会话、网关项目选择和分支管理。普通 CLI 工作目录和 Agent 工具的读写权限仍由执行机配置与沙箱决定。授权前请核对项目和首条消息，工作区内的文件可能在本轮被修改。

### 让项目 Bot 持续关注工作区

1. 在「直接会话」打开项目，在右栏点「新建 Bot」。选择需要巡视的 1 至 8 个工作区。同一项目的其他目录和将来创建的工作树需要另行勾选。项目的目录关联和 Bot 的巡视范围分别保存。
2. 默认使用本地规则，保存后点「立即巡视」。Bot 会检查待审批、等待输入、失败、同一目录中多个 Agent 同时执行和未提交的 Git 改动。离线设备会在「巡视记录」里显示提示。巡视只读，不接管会话，也不派工。
3. 如需自动检查，点「启用定时」。默认每 4 小时一次，可改为每 15 分钟、1 小时、12 小时或 24 小时。启用后立即检查，关闭网页后只要 Hub 仍在运行就会继续。电脑休眠或服务停止期间错过的巡视，恢复后最多补一次。随时可以暂停。
4. 如需模型分析，点 Bot 右上角的设置，选择「模型分析」及助理、模型和 Thinking。可以在「长期记忆」里写下“Mac 负责审查，bbk 负责训练”等约定。模型会收到项目和 Bot 名称、指令、记忆、会话标题与状态、Agent、分支名和改动标记，以及最近 12 条建议及处理状态。巡视不读取会话正文或文件差异。选择云端模型前，请检查标题和记忆中是否含有敏感信息。定时调用可能消耗额度。
5. 从左侧「项目 Bot」查看未读数，点名称回到右栏。建议可收藏、完成、忽略或从「已处理」中恢复。对于巡视多个工作区的 Bot，先给模型建议选择目标目录，再收藏或点「交给助理」创建待编辑的草稿。每个 Bot 保留最近 12 次巡视和 48 条建议，书签独立保存。

定时巡视会比较会话列表与状态、分支、提交和有无改动。状态相同会跳过模型分析。继续修改已有未提交改动的文件时，状态可能保持不变。此时可用「立即巡视」重新分析。移除巡视目录会清除该目录的规则建议和此前的模型建议，请同时检查长期记忆及收藏。

### 委派训练和后台任务

进入“助理”，输入“让 bbk 跑一轮简单的神经网络训练”。核对目标设备并批准后，bbk 用 Node 子进程执行固定的 `train-smoke` CPU 样例。它以四条样本训练一个线性神经元一轮，预期均方误差从 10 降到 2.5。也可以指定本机，或让助理把一段文字交给其他可用 Agent 分析。每次委派都要确认。设备详情中能查看硬件、CLI 检测状态和配置提示。

默认助理为 Codex。CLI 需先完成各自的登录或本地模型配置。Mac 上可双击 `gemini-login.command` 打开 Gemini CLI，按提示完成登录。可用 `CODEX_BIN`、`GEMINI_BIN` 和 `DSH_BIN` 覆盖可执行文件位置。DeepSeek Harness 优先读取桌面配置中的本机模型，也可通过 `DSH_LOCAL_PATCH` 指定本地模型配置。配置变更后重启服务。

任务随页面关闭继续执行。网络恢复后 Hub 用原任务 ID 向执行机查询结果。执行服务重启时无法确认的运行会标记为中断，必须重新提交才能再跑。

### 异地使用 UU 远程

同一受信局域网内，bbk 默认直连 Mac。两台电脑分开后可以沿用 UU 的 SSH 映射。

1. 保持 Mac 的 `desktop.command` 和 Windows 的 Spoke 运行。两端使用同一版本和同一个配对凭据。
2. 在 UU 远程中将 Mac 本地 TCP 端口 `2222` 转发到 bbk 的 SSH 端口 `22`。确认 Mac 的 SSH 别名 `bbk` 使用 `127.0.0.1` 和端口 `2222`，并已核对过 Windows 主机密钥。
3. 在 Mac 上双击 `uu.command`，保持终端打开。它通过 SSH 反向转发，把 bbk 的 `127.0.0.1:14310` 接到 Mac 的 `127.0.0.1:4311`。这个入口只接受设备 WebSocket。不要把控制台端口 `4310` 转发到其他电脑。
4. 直连失败时，Spoke 会交替尝试直连和隧道。连通后，控制台设备栏会显示 IP 地址或“端口映射”。回到局域网后可用 Ctrl+C 关闭隧道，bbk 会重新尝试直连。如果 UU 映射中断导致 SSH 退出，恢复映射后再打开 `uu.command`。

使用 `--fallback-hub` 时，两端会在交换会话前用随机挑战核对配对凭据。局域网的 `ws://` 消息正文仍为明文，应只在受信网络使用。在不受信网络中可将 Windows 的 `--hub` 直接设为 `ws://127.0.0.1:14310/ws/daemon`，只经 SSH 隧道连接。

## 核心能力

- **跨网络多电脑聚合（Hub / Hub-Only VPS 中继 + Spoke 出站）**：
  - 既可以在局域网 / Tailscale 本机直接启 Hub；
  - 也可以在轻量 VPS 上以 `--mode hub-only` 运行纯中继 Hub，家里电脑、公司电脑、云主机各自以 `--hub wss://...` 出站连接，手机只需访问一个入口即可统管全部电脑。
- **原生 ACP、后台 CLI 和 `harness-remote` 网关**
  - 原生适配 **DeepSeek Harness (`dsh`)**、**Codex CLI (`codex`)**、**Gemini CLI (`gemini`)** 与内置 **Simulator**；
  - 支持通过 `--harness-remote` 桥接本机运行的 `harness-remote` 网关，直接复用其 DeepSeek ACP / Codex / Claude / OpenCode 等能力，并把权限审批统一汇入手机端。
- **跨电脑轻量多智能体协作（Mailbox + ≤1MB Artifact）**：
  - 不需要共享硬盘或全量同步代码库，跨电脑 Agent 通过 **Mailbox + 结构化摘要 + Diff + 轻量 Artifact（≤1MB/个，最多 5 个）** 进行低文件密度的精准协作。
  - 内置 **Planner → Coder → Reviewer** 跨机工作流编排，支持在手机端对交接节点进行一键审批放行。
- **Web 控制台与持久化**：使用 Node.js 24 内置的 `node:sqlite` 保存对话、任务、审批、已收到的事件及会话用量。

## 环境要求

- **Node.js >= 24.0.0**（使用内置 `node:sqlite`）
- 可选：`codex`、`@deepseek-ai/dsh`（`dsh`）、`gemini`，或本机运行中的 `harness-remote`

## 兼容模式与原有 PWA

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

### 1. 公网 VPS 跨网聚合模式（可选）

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
