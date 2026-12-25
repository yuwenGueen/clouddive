# CloudDive Cindy Plugin — Local Directory & Multi-Scope VaultProvider Contract (v0.5.13)

# CloudDive 插件独立本机目录与多隔离 Vault 域接入契约

This document specifies the standalone local filesystem layout of the **CloudDive Cindy Plugin (`id: "clouddive"`)**, the **multi-scope isolated Vault architecture (`vaults/<scope>/`)**, the pluggable **`VaultProvider`** contract, and the **Fail-Closed isolated proxy channel** without any dependency on `clouddive` CLI (`~/.config/clouddive`).

本文档定义 CloudDive Cindy 插件的**独立本机目录规范（v2）**、**多隔离 Vault 域（`vaults/<scope>/`）**、**可插拔本地 `VaultProvider` 契约**及**隔离域受限代发通道**。该目录完全独立于 CloudDive CLI（`~/.config/clouddive`），面向纯新用户与多账号/多项目严格隔离场景。

---

## 1. Independent Plugin Directory Layout (Schema v2) / 独立插件目录规范

- **Default path / 默认路径**：`~/.clouddive-plugin`
- **Environment override / 环境变量覆盖**：`CLOUDDIVE_PLUGIN_HOME=/abs/path/to/plugin-home`
- **Decoupling / 完全解耦**：NEVER reads or writes `~/.config/clouddive` during normal operation.
- **Strict Unix permissions / 严格权限**：
  - Directories (`<pluginHome>`, `profiles/`, `vaults/`, `vaults/<scope>/`, `state/`): **`0700`**
  - Sensitive metadata, keyfiles & encrypted files (`manifest.json`, `profiles/index.json`, `vaults/<scope>/provider.json`, `vaults/<scope>/.master.key`, `vaults/<scope>/secrets.enc`): **`0600`**
- **Confinement / 路径防逃逸**：Every path resolved by `node/vault-provider.cjs` is checked via `fs.realpathSync` + per-segment symlink verification. Path traversal (`..`) and symlinks escaping `<pluginHome>` or a scope's own `vaults/<scope>/` directory are unconditionally rejected.
- **v1 Backward Compatibility / v1 平滑兼容**：If a legacy home contains `vault/provider.json` without `vaults/default/provider.json`, it is automatically read as the `default` scope (and preserved when upgrading to schema v2 via `plugin/init_home`).

```text
~/.clouddive-plugin/                # 0700 (or $CLOUDDIVE_PLUGIN_HOME)
├── manifest.json                   # 0600 — schemaVersion: 2, defaultVaultScope: "default"
├── profiles/                       # 0700 — non-secret profile metadata registry (synced from /kv)
│   └── index.json                  # 0600 — zero secrets (includes vaultMode, vaultScope, secretsRepo, secretsFile)
├── vaults/                         # 0700 — multi-scope Vault root
│   ├── default/                    # 0700 — global default scope (default: cindy-vault)
│   │   └── provider.json           # 0600
│   └── <isolated-scope>/           # 0700 — isolated local Vault scope (slug: ^[a-z0-9][a-z0-9_-]{0,47}$)
│       ├── provider.json           # 0600 — mode: file-encrypted | local-http | exec-bridge
│       ├── .master.key             # 0600 — optional per-scope 32-byte random master key (when passphraseEnv unset)
│       └── secrets.enc             # 0600 — AES-256-GCM + scrypt + scope-bound AAD
└── state/                          # 0700 — lightweight local cache & runtime metadata
```

### `manifest.json` Schema (v2)

```json
{
  "schemaVersion": 2,
  "pluginId": "clouddive",
  "pluginVersion": "0.5.13",
  "defaultVaultScope": "default",
  "activeVaultProvider": "cindy-vault",
  "layout": {
    "profiles": "profiles",
    "vaults": "vaults",
    "state": "state"
  },
  "createdAt": "2026-12-24T00:00:00.000Z",
  "updatedAt": "2026-12-24T00:00:00.000Z"
}
```

### `profiles/index.json` Schema (Non-Secret Only)

Synced automatically from Cindy `/kv` whenever profiles are created or updated. Strictly whitelists non-secret fields (`id`, `label`, `backend`, `repo`, `branch`, `port`, `stateTag`, `cpus`, `resolution`, `machine`, `location`, `secretsRepo`, `secretsFile`, `vaultMode`, `vaultScope`, `vaultProviderMode`, `workdirBinding`, `sessionBinding`, `taskKindBinding`). **Tokens and keys are never written here.**

---

## 2. Game-Save Vault Isolation Model & Three-Layer Fail-Closed Rules / 游戏建档式隔离与三层铁律

A profile's Vault ownership (`vaultMode: "inherit"` vs `vaultMode: "isolated"`) is chosen **only when creating a new profile** and becomes **read-only** afterward (preventing archive key mismatch or cross-account leakage).

1. **Physical & Cryptographic Isolation / 物理与密码学隔离**：
   - Scope names MUST match `^[a-z0-9][a-z0-9_-]{0,47}$` and are forbidden from being `default`, `..`, `/`, or `\`.
   - Every isolated scope `<scope>` is strictly confined to `vaults/<scope>/` (`file` and `keyFile` outside `vaults/<scope>/` are refused with `VAULT_PATH_ESCAPE`).
   - `file-encrypted` uses AES-256-GCM + `scrypt` (`N=16384, r=8, p=1`), per-write random 16-byte salt & 12-byte IV, a unique per-scope master key, and **scope-bound AAD** (`"clouddive-plugin-vault-v2:scope:<scope>"`) plus `envelope.scope === scope` validation. Ciphertext copied from scope A to scope B cannot be decrypted even if both used the same passphrase.
   - Deleting or updating scope A has zero effect on `default` or scope B.
2. **Strict No-Fallback (Fail-Closed) / 严格不串读**：
   - When a profile has `vaultMode: "isolated"`, all status checks, repo creation, secret syncs, workspace boots, and gateway calls read **exclusively** from `vaults/<scope>/`.
   - If the scope or a required key (`cnb_token`, `github_token`, `clouddive_api_token`, `archive_key`) is missing, the plugin fails closed with `VAULT_SCOPE_NOT_FOUND` or `VAULT_SECRET_MISSING` naming `<scope>` and **never falls back** to the global `default` Cindy Vault or host `gh` CLI login.
   - Isolated profiles route CNB / GitHub / Gateway HTTPS requests through the Node Worker's restricted `vault/proxy_fetch` method instead of `cindy.fetch`.
3. **Independent Remote Secret Mapping / 独立远端密钥映射**：
   - Newly created CNB profiles automatically derive a per-profile secrets filename (`clouddive-<safe-profile-id>.yml`) inside `<owner>/secrets` (customizable in the optional collapsed form section) so multiple profiles do not collide on `clouddive.yml`.
   - Legacy profiles retain their existing `secretsRepo` / `secretsFile` (defaulting to `clouddive.yml`) for full backward compatibility.

### Local Master Key Security Boundary / 本地主密钥保护边界

When creating an isolated `file-encrypted` scope without setting `passphraseEnv`, the plugin auto-generates a unique 32-byte CSPRNG `.master.key` (`0600`) inside `vaults/<scope>/.master.key`:

- **What it guarantees**: Zero-friction UX inside Cindy without repeated password prompts, full cross-scope cryptographic & physical separation, strict POSIX `0700`/`0600` isolation against other OS accounts, and zero exposure to `/kv`, browser sandbox (`main.js`/UI), AI tools, or logs.
- **Threat-model boundary**: Because `.master.key` resides on disk alongside `secrets.enc` under the same OS user (`0600`), another process running as the **same OS user** with filesystem read access could read both files. Users requiring off-disk master key protection or enterprise KMS/HSM custody should configure either `passphraseEnv` (passphrase held outside disk) or `local-http` (external loopback Vault daemon such as HashiCorp Vault Agent).

---

## 3. Standard Secret Key Catalog / 标准凭证键清单

| Key | Purpose |
| --- | --- |
| `cnb_token` | CNB API & Git access token (`api.cnb.cool` / `cnb.cool`) |
| `github_token` | GitHub PAT (`api.github.com` / Codespaces secrets) |
| `clouddive_api_token` | CloudDive gateway bearer token (`CLOUDDIVE_API_TOKEN`) |
| `archive_key` | Encrypted desktop snapshot key (`CLOUDDIVE_ARCHIVE_KEY`) |
| `cnb_git_token` | Method-scoped CNB Git sync token (global `cindy-vault` only) |
| `gateway_sync_token` | Method-scoped copy of `CLOUDDIVE_API_TOKEN` (global `cindy-vault` only) |
| `github_sync_pat` | Method-scoped GitHub PAT copy (global `cindy-vault` only) |

---

## 4. `provider.json` Modes & Schemas / 可插拔 Vault 提供方模式

The global `default` scope **always defaults to `cindy-vault`**. Isolated scopes (`vaults/<scope>/provider.json`) MUST use `provider: "local-vault"` (`cindy-vault` is rejected inside isolated scopes).

### Mode A: `cindy-vault` (`default` scope only / 全局默认推荐)

```json
{
  "schemaVersion": 2,
  "scope": "default",
  "provider": "cindy-vault",
  "mode": "host-safe-storage"
}
```

### Mode B: `local-vault` → `file-encrypted` (Local AES-256-GCM File)

```json
{
  "schemaVersion": 2,
  "scope": "work",
  "provider": "local-vault",
  "mode": "file-encrypted",
  "file": "vaults/work/secrets.enc",
  "keyFile": "vaults/work/.master.key",
  "kdf": "scrypt"
}
```

- For isolated scopes, `file` and `keyFile` MUST stay strictly inside `vaults/<scope>/` (no `..`, no symlinks, no cross-scope paths).
- Optionally replace `keyFile` with `"passphraseEnv": "MY_SCOPE_VAULT_PASS"` to keep the passphrase off disk. Isolated scopes do **not** inherit the global `CLOUDDIVE_VAULT_PASSPHRASE` env var unless explicitly configured.

### Mode C: `local-vault` → `local-http` (Loopback HTTP Vault Gateway)

```json
{
  "schemaVersion": 2,
  "scope": "corp",
  "provider": "local-vault",
  "mode": "local-http",
  "endpoint": "http://127.0.0.1:8200",
  "healthPath": "/v1/sys/health",
  "statusPath": "",
  "secretPathTemplate": "/v1/secret/data/clouddive/corp/{key}",
  "valueJsonPath": "data.data.value",
  "tokenEnv": "CLOUDDIVE_LOCAL_VAULT_TOKEN",
  "tokenHeader": "X-Vault-Token",
  "timeoutMs": 5000
}
```

- **Loopback-only enforcement**: `endpoint` hostname MUST be `127.0.0.1`, `localhost`, or `[::1]` (`VAULT_LOOPBACK_REQUIRED`).
- **Redirects forbidden**: Any `3xx` response fails closed (`VAULT_REDIRECT_FORBIDDEN`).
- **Single-key atomic replacement & clearSeq fencing contract (v0.5.13+)**: `local-http` and `exec-bridge` backends store AI model credentials as a single atomic JSON key **`chat_api_key_bundle`** (`{"v":2,"keyGen":<int>,"apiKey":"...","provider":"...","baseUrl":"..."}`) and MUST provide atomic single-key full-value replacement semantics.
  - **KV `pendingClear` vs Worker `clearVerified` separation & mixed-parameter rejection**: `/kv` (`ai_key_push_gates[scope]`, plus monotonic `_kvRev`, `_kvWriteId`, and `host_inject_seq`) persists `pendingClear` (`{ clearSeq, minKeyGen, reason }`) *before* invoking Worker so a dropped or failed clear RPC can be replayed idempotently with exact `(clearSeq, minKeyGen)` without double-bumping `minKeyGen`; `/kv` clears `pendingClear` only upon a strict verified Worker receipt (`ok: true`, matching `scope`, `clearVerified: true`, exact `clearSeq` & `minKeyGen`). Both `main.js` deserialization and pre-reservation/replay/clear-increment layers strictly validate `gate` fields (`clearSeq`, `minKeyGen`, `lastVerifiedKeyGen`, `nextIssuedKeyGen`) and `pendingClear` against the owning `gate`'s `(clearSeq, minKeyGen)` tuple with zero `Number()` coercion or `||` fallback (`PENDING_CLEAR_CORRUPT` with 0 writes and raw preservation on anomaly). Both `worker.cjs` (pre-projection) and `vault-provider.cjs` reject mixed parameters via `Object.prototype.hasOwnProperty` (`INVALID_CHAT_KEY_PARAMS`): `vault/clear_chat_api_key` forbids `expectedClearSeq`/`keyGen`/`saveOpId` and all save payloads (`apiKey`/`value`/`secret`/`provider`/`baseUrl`/`model`/`chatConfig`); `vault/set_chat_api_key` forbids `clearSeq`. Independently, Worker's `vaults/<scope>/.chat-key-state.json` (`0600`, non-secret) tracks `clearSeq`, `clearVerified`, `minKeyGen`, `blocked`, `lastVerifiedSaveOpId`, `lastVerifiedKeyGen`, `pendingOpId`, and `unverifiedWrite` inside `<scope>.lock`. Non-file `DELETE` enforces post-delete readback verification of `chat_api_key_bundle`, `chat_api_key`, and `chat_api_key_origin` (`VAULT_CLEAR_UNVERIFIED` if any remains).
  - **Cindy Host `/kv` Fail-Closed cross-VM lock, Write-Ahead `pendingPut`, and absolute `notAfter` cancel boundary**: Because Cindy Host `/kv` does not natively guarantee conditional CAS (`If-Match`), whenever `cindy.node?.request` is absent and server-side CAS is not explicitly confirmed, `main.js` **refuses ALL whole-object `PUT /kv` writes** (including ordinary preference saves) with **`KV_CROSS_VM_LOCK_UNAVAILABLE`** — it never falls back to unlocked whole-object writes. When `cindy.node.request` is present, `main.js` pre-generates a unique `lockId` bound to an immovable absolute deadline `notAfter` and acquires `vaults/.locks/_kv.lock` (`{ pid, lockId, clientId, acquiredAt, notAfter, pendingPut, quarantined }`). Definite synchronous refusals in `worker.cjs` (`KV_LOCK_QUARANTINED_PUT_UNKNOWN`, `KV_LOCK_REQUEST_EXPIRED`, `KV_LOCK_ORPHANED_REQUIRES_RECOVERY`, `KV_LOCK_TIMEOUT` / `VAULT_KV_LOCK_BUSY`, `KV_LOCK_CANCELLED`) return structured `{ ok: false, lockNotAcquired: true, errorCode, message }` so `main.js` writes zero cancel tombstones unless the acquire outcome is genuinely uncertain. Every whole-object `PUT /kv` writes `_kvRev` (`nextRev = prevRev + 1`) and unique `_kvWriteId`, persists Write-Ahead `pendingPut` (`expectedRev: nextRev`, `previousRev: prevRev`) via `vault/begin_kv_put` (atomically replacing `_kv.lock` and refreshing `(dev, ino)` before `PUT`). Definite terminal HTTP outcomes are strictly limited to **`200 / 201 / 204`** (excluding `202`) and **`409 / 412`**; every other status (`202`, `4xx`, `5xx`, thrown error, empty response) triggers an in-lock read-only `GET /kv` strictly verifying `GET._kvRev === nextRev && GET._kvWriteId === writeId` before `vault/commit_kv_put` (which rejects quarantined locks with `KV_COMMIT_FORBIDDEN_WHEN_QUARANTINED` and strictly requires explicit matching `(dev, ino)`), and otherwise persists `quarantined: true` via `vault/quarantine_kv_put` and throws `KV_WRITE_OUTCOME_UNKNOWN`. Contending writers strictly distinguish a normal in-flight `pendingPut` (valid positive safe-integer live holder PID, `quarantined !== true` → bounded backoff wait until release or `notAfter`) from a quarantined, invalid-PID, or dead-PID `pendingPut` (immediate `KV_LOCK_QUARANTINED_PUT_UNKNOWN`). Quarantine can only be cleared via `vault/reconcile_kv_quarantine` — which relies on a genuine read-only `GET /kv` readback result obtained within the same Cindy host trust boundary, validates `Number.isSafeInteger(pid) && pid > 0` before checking dead-PID status (rejecting invalid/non-positive PID with `KV_LOCK_CORRUPT` and live non-quarantined in-flight `pendingPut` with `KV_LOCK_NOT_QUARANTINED`), and requires exact `(lockId, writeId, observedRev === pendingPut.expectedRev, observedWriteId === writeId)` — or explicit `vault/force_recover_kv_lock` (exact `lockId`/`writeId`, `confirmInFlightPutExcluded: true`, and non-empty `reason`; bare `force: true` is rejected). Normal release passes `cancelPending: false` (writing zero cancel tombstones) and strictly verifies double-layer `released === true` (`KV_LOCK_RELEASE_NOT_EFFECTIVE` otherwise); uncertain acquire outcomes pass `cancelPending: true` with `notAfter`, persisting cross-Worker cancel markers under `vaults/.locks/_kv_cancel/<safeLockId>.json` (retained past `notAfter + clockSkewSafetyMs`) while `acquireKvLock` checks `Date.now() > notAfter` and disk cancel markers at entry, before every retry, and before returning.
  - **Revocation settlement boundary under `filtered: true` & HTTP `202` deletion**: Full-instance (`allInstances: true`) obligations require a pre-list snapshot (`preListEligibleObs` captured strictly before `listRunningWorkspaces`), `paginationComplete === true`, and `coverageComplete === true` (so `filtered: true` or any listing anomaly vetoes full-profile finalization). For a targeted obligation (`allInstances: false`), each individual target `SN` in `targetSns` has exactly three equivalent settlement credentials: **(a)** a genuine gateway revocation receipt with `watermarkRecorded === true` (settled independently via `markObligationSnClearedInKv` even under `filtered: true`), **(b)** a confirmed `opDown` terminal instance deletion returning HTTP `200`/`204` (strictly excluding HTTP `202 Accepted`), or **(c)** a complete full-status listing (`paginationComplete === true && coverageComplete === true`, excluding `filtered: true`) explicitly observing that target `SN` in an irreversible terminal deletion state `deleted`/`removed` (excluding `archived`), which settles via `finalizeObligationInKv` constrained by `preListEligibleObs` even when `running.length === 0`. HTTP `202 Accepted` on teardown is never counted as `deleted`, never settles obligations, and blocks `restart`.
  - **HTTP 404, missing/empty contradiction & repository slug comparison contract**: `local-http` HTTP 404 only counts as missing under explicit JSON missing protocols (`{ errors: [] }`, `{ data: null }`, `{ found: false }`, or explicit `not_found`/`secret_not_found`/`key_not_found`); empty non-HTML 404s, HTML 404s, and permission/route 404s fail closed (`VAULT_HTTP_ERROR`), while ALL missing/empty branches (including HTTP 404, `found: false`, and `errors: []`) uniformly inspect both configured `valueJsonPath` and top-level `value` and fail closed with `VAULT_CORRUPT_SECRET` if any non-empty value is present. `exec-bridge` rejects contradictory `{ found: true, value: null }` and `{ found: false | errors: [], value: "<non-empty>" }` payloads with `VAULT_CORRUPT_SECRET`. CNB/GitHub repository visibility checks require strict primitive types (`typeof visibility === 'string'` for CNB, `typeof private === 'boolean'` for GitHub), and repository slug continuity comparisons (`retSlug` vs requested `fullRepo`) are explicitly case-insensitive (`toLowerCase()`) alongside exact scalar `repoStableId` equality. Cross-Worker scope locks (`<scope>.lock`), cross-VM KV mutex (`_kv.lock`), persistent cancel markers (`_kv_cancel/`), and active initialization leases (`<scope>.init-lease.json`, requiring `draining === true && activeOps.length === 0` plus exact `expectedInitOpId`/`expectedGeneration` for idle handover, and checking `isPidAlive(op.pid)` across all `activeOps`) reside under `vaults/.locks/` (`0600`).
- **POSIX Node.js atomic file & fsync boundary**: Within the cross-Worker scope lock on standard local POSIX filesystems, `provider.json` updates use checked `wx` temp + `fstatSync` + self-inode `ownedFiles` sync + `renameSync` (never in-place `O_TRUNC`), `secrets.enc` replacements refresh `(dev, ino)` in `ownedFiles` from the written `tmpFd`'s `fstatSync`, and `fsyncSync` only ignores explicit unsupported errno codes (`EINVAL` / `ENOTSUP` / `EOPNOTSUPP`) while propagating real I/O or quota errors (`ENOSPC`, `EIO`, `EBADF`, `EROFS`, `EPERM`). Because standard Node.js `fs` lacks `unlinkat`/`renameat2` directory-fd primitives, an uncooperative external process outside the scope lock racing between `lstatSync` and `renameSync`/`unlinkSync` cannot be prevented atomically in pure JS; within the scope lock, this implementation verifies `(dev, ino)` identity and aborts destructive writes/rollbacks on detected mismatch (`VAULT_IDENTITY_MISMATCH` / `VAULT_ROLLBACK_IDENTITY_MISMATCH`).

### Mode D: `local-vault` → `exec-bridge` (Allowlisted Local Adapter Binary, Off by Default)

Same allowlist & `shell: false` contract, passing `scope` in both JSON stdin payload and `CLOUDDIVE_VAULT_SCOPE` env var.

---

## 5. Restricted Isolated Proxy (`vault/proxy_fetch`) & Security Redlines / 受限代发与安全红线

1. **Hardcoded HTTPS Host Allowlist**: `vault/proxy_fetch` permits ONLY the exact same 4 hosts declared in `ghost.json` (`https://api.cnb.cool`, `https://api.github.com`, `https://*.cnb.run`, `https://*.app.github.dev`). Plain `http://`, arbitrary external hosts, non-443 ports, and embedded URL credentials are refused with `PROXY_HOST_FORBIDDEN`.
2. **No Host/Auth Header Spoofing & No Redirects**: Custom `Host` (`PROXY_HOST_HEADER_FORBIDDEN`), caller-supplied `Authorization` (`PROXY_AUTH_HEADER_FORBIDDEN`), and all `3xx` HTTP redirects (`PROXY_REDIRECT_FORBIDDEN`) are unconditionally rejected.
3. **Zero Plaintext Leakage**: Credentials are read and injected strictly inside `node/worker.cjs` and scrubbed via `sanitizeSecretText` from response bodies, headers, and errors. Plaintext tokens NEVER return to `main.js`, `/kv`, UI state, AI tool outputs, or stdout/stderr.
4. **Zero Permission Expansion**: Multi-scope isolated Vaults, account repo discovery, and lossless remote secret adoption require zero new manifest permissions.
