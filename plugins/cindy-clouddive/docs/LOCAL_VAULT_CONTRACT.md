# CloudDive Cindy Plugin — Local Directory & VaultProvider Contract (v1.2.0)

# CloudDive 插件独立本机目录与本地 Vault 接入契约

This document specifies the standalone local filesystem layout of the **CloudDive Cindy Plugin (`id: "clouddive"`)** and the pluggable **`VaultProvider`** contract for integrating external or local Vault systems without any dependency on `clouddive` CLI (`~/.config/clouddive`).

本文档定义 CloudDive Cindy 插件的**独立本机目录规范**与**可插拔本地 Vault 接入契约**。该目录完全独立于 CloudDive CLI（`~/.config/clouddive`），面向从未安装过 CLI 的纯新用户与企业/本地密钥管理生态。

---

## 1. Independent Plugin Directory Layout / 独立插件目录规范

- **Default path / 默认路径**：`~/.clouddive-plugin`
- **Environment override / 环境变量覆盖**：`CLOUDDIVE_PLUGIN_HOME=/abs/path/to/plugin-home`
- **Decoupling / 完全解耦**：NEVER reads or writes `~/.config/clouddive` during normal operation.
- **Strict Unix permissions / 严格权限**：
  - Directories (`<pluginHome>`, `profiles/`, `vault/`, `state/`): **`0700`**
  - Sensitive metadata & encrypted files (`manifest.json`, `profiles/index.json`, `vault/provider.json`, `vault/secrets.enc`): **`0600`**
- **Confinement / 路径防逃逸**：Every path resolved by `node/vault-provider.cjs` is checked via `fs.realpathSync` + per-segment symlink verification. Path traversal (`..`) and symlinks escaping `<pluginHome>` (or `<pluginHome>/vault/`) are unconditionally rejected.

```text
~/.clouddive-plugin/                # 0700 (or $CLOUDDIVE_PLUGIN_HOME)
├── manifest.json                   # 0600 — schemaVersion, pluginId, activeVaultProvider
├── profiles/                       # 0700 — non-secret profile metadata registry (synced from /kv)
│   └── index.json                  # 0600 — zero secrets; safe for external tooling discovery
├── vault/                          # 0700 — local Vault integration root
│   ├── provider.json               # 0600 — active VaultProvider descriptor (default: cindy-vault)
│   └── secrets.enc                 # 0600 — optional AES-256-GCM store (only when file-encrypted enabled)
└── state/                          # 0700 — lightweight local cache & runtime metadata
```

### `manifest.json` Schema

```json
{
  "schemaVersion": 1,
  "pluginId": "clouddive",
  "pluginVersion": "1.2.0",
  "activeVaultProvider": "cindy-vault",
  "layout": {
    "profiles": "profiles",
    "vault": "vault",
    "state": "state"
  },
  "createdAt": "2026-12-24T00:00:00.000Z",
  "updatedAt": "2026-12-24T00:00:00.000Z"
}
```

### `profiles/index.json` Schema (Non-Secret Only)

Synced automatically from Cindy `/kv` whenever profiles are created or updated. Strictly whitelists non-secret fields (`id`, `label`, `backend`, `repo`, `branch`, `port`, `stateTag`, `cpus`, `resolution`, `machine`, `location`, `secretsRepo`, `secretsFile`, `workdirBinding`, `sessionBinding`, `taskKindBinding`). **Tokens and keys are never written here.**

---

## 2. Standard Secret Key Catalog / 标准凭证键清单

| Key | Purpose |
| --- | --- |
| `cnb_token` | CNB API access token (`api.cnb.cool`) |
| `github_token` | GitHub fallback PAT (`api.github.com`, when local `gh` CLI is unavailable) |
| `clouddive_api_token` | CloudDive gateway bearer token (`CLOUDDIVE_API_TOKEN`) |
| `archive_key` | Encrypted desktop snapshot key (`CLOUDDIVE_ARCHIVE_KEY`) |
| `cnb_git_token` | Method-scoped CNB Git sync token (private repo bootstrap & `.cnb.yml` patching) |
| `gateway_sync_token` | Method-scoped copy of `CLOUDDIVE_API_TOKEN` for remote secret sync |
| `github_sync_pat` | Method-scoped GitHub PAT copy for Codespaces secret sync |

---

## 3. `vault/provider.json` Modes & Schemas / 可插拔 Vault 提供方模式

The plugin **always defaults to `cindy-vault`**. Switch to `local-vault` only when explicitly integrating a local Vault system.

### Mode A: `cindy-vault` (Default / 默认推荐)

Delegates all secrets to Cindy Host's native encrypted vault (`network.secrets` + `node.secretBindings`). Zero extra setup, zero plaintext on disk.

```json
{
  "schemaVersion": 1,
  "provider": "cindy-vault",
  "mode": "host-safe-storage"
}
```

### Mode B: `local-vault` → `file-encrypted` (Local AES-256-GCM File)

Stores an authenticated AES-256-GCM encrypted file inside `<pluginHome>/vault/` using per-write random 16-byte salt (`scrypt`, `N=16384, r=8, p=1`), random 12-byte IV, and AAD `"clouddive-plugin-vault-v1"`.

```json
{
  "schemaVersion": 1,
  "provider": "local-vault",
  "mode": "file-encrypted",
  "file": "vault/secrets.enc",
  "passphraseEnv": "CLOUDDIVE_VAULT_PASSPHRASE",
  "kdf": "scrypt"
}
```

- `file` MUST be a relative path confined strictly inside `<pluginHome>/vault/` (no `..`, no symlinks).
- Passphrase MUST be provided via `passphraseEnv` (or an optional `0600`-enforced `keyFile` inside `vault/`). **Never store passphrases in `provider.json` or `/kv`.**

### Mode C: `local-vault` → `local-http` (Loopback HTTP Vault Gateway)

Connects to a local Vault service (e.g., HashiCorp Vault dev/agent proxy or a custom local Vault HTTP daemon) bound strictly to loopback.

```json
{
  "schemaVersion": 1,
  "provider": "local-vault",
  "mode": "local-http",
  "endpoint": "http://127.0.0.1:8200",
  "healthPath": "/v1/sys/health",
  "statusPath": "",
  "secretPathTemplate": "/v1/secret/data/clouddive/{key}",
  "valueJsonPath": "data.data.value",
  "tokenEnv": "CLOUDDIVE_LOCAL_VAULT_TOKEN",
  "tokenHeader": "X-Vault-Token",
  "timeoutMs": 5000
}
```

- **Loopback-only enforcement**: `endpoint` hostname MUST be `127.0.0.1`, `localhost`, or `[::1]`. Any external, LAN, metadata (`169.254.169.254`), or wildcard (`0.0.0.0`) address is refused with `VAULT_LOOPBACK_REQUIRED`.
- **Redirects forbidden**: Any `3xx` response fails closed (`VAULT_REDIRECT_FORBIDDEN`) so loopback requests cannot be bounced externally.
- **No token in JSON**: Auth tokens are read exclusively from `process.env[tokenEnv]`.

### Mode D: `local-vault` → `exec-bridge` (Allowlisted Local Adapter Binary, Off by Default)

Integrates a local Vault CLI adapter over JSON stdin/stdout. Disabled unless `"enabled": true` is explicitly set.

```json
{
  "schemaVersion": 1,
  "provider": "local-vault",
  "mode": "exec-bridge",
  "enabled": true,
  "command": "/abs/path/to/clouddive-vault-bridge",
  "allowedCommands": ["/abs/path/to/clouddive-vault-bridge"],
  "timeoutMs": 5000
}
```

- Invoked with `spawnSync(realCmd, [], { shell: false })`. Direct shells (`sh`, `bash`, `zsh`, `cmd`, `pwsh`) are rejected.
- `command` MUST be an absolute path whose `realpathSync` appears in `allowedCommands`.
- **JSON stdin/stdout protocol**:
  - Health: stdin `{"op":"health"}` → stdout `{"ok":true,"healthy":true,"detail":"..."}`
  - Status: stdin `{"op":"status","keys":["cnb_token",...]}` → stdout `{"ok":true,"healthy":true,"keys":{"cnb_token":true,...}}`
  - Get: stdin `{"op":"get","key":"cnb_token"}` → stdout `{"ok":true,"value":"..."}`
  - Set: stdin `{"op":"set","key":"cnb_token","value":"..."}` → stdout `{"ok":true}`
  - Delete: stdin `{"op":"delete","key":"cnb_token"}` → stdout `{"ok":true}`

---

## 4. Security Redlines / 安全红线

1. **Zero plaintext leakage**：All RPCs (`plugin/home_status`, `plugin/init_home`, `vault/status`, `vault/health_check`), `clouddive_status`, `clouddive_manage({ operation: "doctor" })`, `/kv`, UI state, and logs NEVER return plaintext secret values, passphrases, or key tails — only `{ ok, provider, mode, healthy, keys: { <k>: boolean } }`.
2. **Default unchanged**：Without user modification to `<pluginHome>/vault/provider.json`, the plugin always uses `cindy-vault` (Cindy Host safeStorage).
3. **No network boundary expansion**：The plugin manifest `network.hosts` does not expand to arbitrary external Vault hosts; local HTTP Vault adapters are strictly restricted to loopback (`127.0.0.1` / `localhost` / `[::1]`).
