# MultiHarness 助理 — Orca Sandbox Plugin

`@multiharness/orca-plugin` provides an optional sandboxed sidebar panel and local Node worker for [Orca](https://github.com/stablyai/orca). MultiHarness works independently in the Web console even when Orca is absent, outdated, disabled, or unpaired.

## Requirements

- **Node.js**: `>= 24.0.0` (built-in `fetch`, pure ESM, zero external runtime dependencies).
- **MultiHarness Hub**: Running locally on loopback (`http://127.0.0.1:<port>`) with `--enable-orca-plugin` (or `MULTIHARNESS_ENABLE_ORCA_PLUGIN=1`).
- **Orca Host API**:
  - Minimum declared version: `1.9.0` (enables `workspace:read`, `agent:read`, and optional `history:read` via `agent.listSessions`).
  - `1.10.0+`: enables workspace-scoped `orca.agents.list(workspaceId)`.

## Permissions

| Permission | Required | Usage |
| --- | --- | --- |
| `workspace:read` | Yes | `workspace.readContext()`, `workspace.list()`, and workspace switch events |
| `agent:read` | Yes | `agents.list(workspaceId)` on Host API `1.10.0+` |
| `history:read` | Optional | `agent.listSessions(workspaceId)` on Host API `1.9.0+` |
| `workspace:write` | Optional | User-clicked `workspace.open(cwd)` locate action only |

## Installation & Pairing

1. Build the workspace package (`npm run build -w @multiharness/orca-plugin`).
2. Load `apps/orca-plugin/manifest.json` in Orca as a sidebar plugin (`id: multiharness-sidebar`).
3. In the trusted MultiHarness Web console (desktop session), bind the target Orca workspace and issue a short-lived, workspace-scoped pairing (`bindingId` + `workerToken`).
4. Pass the pairing payload into the plugin via `set_pairing`.
   - `workerToken` is held **in memory only** inside `OrcaPluginWorker` and sent exclusively via `Authorization: Bearer <token>` to `http://127.0.0.1:<port>` (or `http://localhost:<port>`) with `redirect: 'error'`.
   - The sandboxed `OrcaSidebarPanel` never calls `fetch` or `localhost` directly; it communicates only through the `workerRequest` RPC bridge.
   - Draft creation (`POST /api/orca-plugin/v1/drafts`) returns `{ draftId, webUrl }`, where `webUrl` carries only the `draftId` reference and never raw prompts or credentials. Approvals and job execution always happen in the Web console.

## Fallback When Orca Is Absent or Outdated

- **Orca absent / plugin disabled**: MultiHarness Web console and CLI/ACP workflows continue operating independently with zero dependency on Orca.
- **Host API `< 1.10.0`**: Worker skips workspace-scoped `agents.list(workspaceId)` and falls back to `workspace.readContext()` only, displaying a capability notice with a direct link to the Web console.
- **Host API `< 1.9.0`**: Worker marks the host API as outdated, skips optional `agent.listSessions` / `agents.list`, and shows a degraded UI banner pointing to the Web console.
- **Denied permissions**:
  - Missing `workspace:read` / `agent:read`: degrades gracefully with clear missing-permission notices and Web console link.
  - Missing `history:read`: omits session metadata cleanly.
  - Missing `workspace:write`: disables `workspace.open` and returns a manual path hint instead.
- **Worker restart / project switch**: Clears in-memory `workerToken` and cached state immediately and prompts for re-pairing in the Web console.

## Disable & Revoke

- **Revoke from Web console**: Unbind or revoke the Orca workspace binding / worker credential in MultiHarness Web settings; subsequent requests fail with `401`/`403` and the Worker clears its in-memory state immediately.
- **Clear inside plugin**: Call `worker.unbind()` / `worker.stop()` or send `{ action: 'clear_state' }` to purge the in-memory token and cached context.
- **Disable in Orca**: Disable or remove `multiharness-sidebar` from Orca's plugin manager. Existing MultiHarness sessions, drafts, and project files are unaffected.
