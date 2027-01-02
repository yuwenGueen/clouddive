# CloudDive Configuration Reference

CloudDive is designed so every operational parameter—from remote OS/Chrome language and timezone to streaming bitrate, idle sleep, reverse proxy rules, and execution policies—can be customized cleanly for **Standalone Docker** (self-hosted VPS, local Linux, or macOS) and **GitHub Codespaces**.

---

## 1. Unified 6-Level Precedence Chain

Every setting resolves deterministically through one shared precedence chain (highest priority first):

| Priority | Source tag in `effectiveConfig` | Where it comes from |
| --- | --- | --- |
| **1** | `runtime` | Live runtime API / CLI overrides (`POST /desktop/locale`, `POST /viewer/locale`, `POST /resolution`, `POST /fps`, `POST /viewer/preferences`, `clouddive locale set`, `clouddive up --lang/--tz/--fps`) and persisted `/var/lib/clouddive/runtime-locale.env` (when container `-e` is unset or `auto`). |
| **2** | `env` | Explicit container environment variables (`docker run -e ...`, Compose `environment:`, or Codespaces Secrets / `containerEnv`). |
| **3** | `config_file` | Read-only declarative config file mounted at `/etc/clouddive/config.env` (or `CLOUDDIVE_CONFIG_FILE`). Safely parsed line-by-line (never `source`d or `eval`ed; secret/script keys rejected). |
| **4** | `region` | Region preset derived from `CLOUDDIVE_REGION` (`global` or `cn`). |
| **5** | `tier` | 4-tier hardware auto-adaptation (`micro` / `lite` / `standard` / `performance`) detected from container cgroup CPU & memory limits. |
| **6** | `default` | Safe built-in defaults. |

### Inspecting Effective Configuration (`GET /status` & `clouddive doctor --json`)

`GET /status` returns an `effectiveConfig` object where each key reports `{ "value": ..., "source": "runtime | env | config_file | region | tier | default" }`.

- **Zero secret leakage**: tokens, archive keys, and model API keys are never included. Proxy credentials in `CLOUDDIVE_PROXY` are automatically redacted to `scheme://***@host:port`, and query strings in `CLOUDDIVE_START_URL` are stripped.
- `clouddive doctor --json` surfaces both `effectiveConfig` and `localeConsistency` (comparing your local `CLOUDDIVE_LANG` / `CLOUDDIVE_TZ` against the live remote desktop).

---

## 2. End-to-End Language & Timezone Synchronization

CloudDive synchronizes language and timezone top-down across all 6 layers:

1. **Viewer Shell UI** (`CLOUDDIVE_VIEWER_LANG` — `auto | en | zh`)
   - Resolution order when `CLOUDDIVE_VIEWER_LANG=auto`:
     `?lang=` URL param > manual `localStorage` toggle > explicit server `CLOUDDIVE_VIEWER_LANG` > derived from `CLOUDDIVE_LANG` (`zh*` → `zh`, other locales → `en`) > browser `navigator.language` > `en`.
2. **Remote Linux OS Locale** (`LANG` / `LC_ALL` / `LANGUAGE` via `CLOUDDIVE_LANG`)
   - 8 built-in UTF-8 system locales baked into the image: `en_US.UTF-8`, `zh_CN.UTF-8`, `zh_TW.UTF-8`, `ja_JP.UTF-8`, `ko_KR.UTF-8`, `fr_FR.UTF-8`, `de_DE.UTF-8`, `es_ES.UTF-8`.
   - Rare valid BCP-47 / POSIX locales pass `--lang` to Chrome while keeping glibc safely on `C.UTF-8` to prevent garbled terminal text.
3. **Remote Timezone** (`TZ` via `CLOUDDIVE_TZ` or `TZ`)
   - Validated against IANA timezone names (e.g., `UTC`, `America/New_York`, `Europe/London`, `Asia/Tokyo`, `Asia/Shanghai`).
4. **Headed Chrome Browser** (`--lang=...` + managed policy `DefaultSearchProvider` & `TranslateEnabled`)
5. **Realtime Voice Copilot** (`CLOUDDIVE_LIVE_LANG` / auto-derived `en-US`, `cmn-CN`, `zh-TW`, `ja-JP`, `ko-KR`, `fr-FR`, `de-DE`, `es-ES`)
6. **Built-in AI Chat Context** (live system prompt reflects current remote `LANG` and `TZ`)

### Live Hot-Sync API & CLI

Switch remote OS, Chrome, timezone, and Viewer defaults at runtime without losing `/workspace` or Chrome profiles:

- **Bearer API**: `GET /desktop/locale` and `POST /desktop/locale`
- **Viewer API** (session-authenticated, Origin-protected): `GET /viewer/locale` and `POST /viewer/locale`
- **Viewer UI**: Settings drawer → **Interface Language** card (toggle optional remote OS & Chrome sync, or pick any built-in locale & IANA timezone and click **Apply to Remote Desktop**).
- **CLI**:
  ```sh
  # Inspect active remote locale, Chrome locale, timezone, and voice defaults
  clouddive locale get --json

  # Hot-sync remote OS + Chrome to Japanese / Tokyo time (gracefully restarts desktop only)
  clouddive locale set --lang ja --tz Asia/Tokyo --apply

  # Or override directly during `clouddive up`
  clouddive up --lang de --tz Europe/Berlin --fps 30
  ```

Updates are atomically persisted to `/var/lib/clouddive/runtime-locale.env` (`0700` dir, `0600` file, isolated outside `/workspace`) and broadcast over `GET /viewer/events` (`event: locale`).

| Variable | Type | Default (Docker) | Valid Values & Behavior |
| --- | --- | --- | --- |
| `CLOUDDIVE_REGION` | enum | `auto` (`global`) | `auto`, `global` (Google + `en_US.UTF-8` + `UTC`), `cn` (Baidu + `zh_CN.UTF-8` + `Asia/Shanghai`). Explicit `CLOUDDIVE_LANG` / `CLOUDDIVE_TZ` / `CLOUDDIVE_SEARCH_ENGINE` always override. |
| `CLOUDDIVE_LANG` | locale | `auto` (`en_US.UTF-8`) | `auto`, `en`, `zh`, `zh-TW`, `ja`, `ko`, `fr`, `de`, `es`, or valid POSIX/BCP-47 locale (e.g. `ja_JP.UTF-8`, `fr-FR`). |
| `CLOUDDIVE_TZ` | IANA TZ | `auto` (`UTC`) | `auto` or valid IANA timezone (e.g. `UTC`, `America/New_York`, `Europe/Berlin`, `Asia/Tokyo`). Also falls back to `TZ`. |
| `CLOUDDIVE_VIEWER_LANG` | enum | `auto` | `auto` (derives from `CLOUDDIVE_LANG` then browser), `en`, `zh`. Never overwrites a user's manual toggle in `localStorage` or `?lang=`. |
| `CLOUDDIVE_LIVE_LANG` | BCP-47 | `auto` | `auto` (derives from `CLOUDDIVE_LANG` / region / backend) or explicit voice code (`en-US`, `cmn-CN`, `zh-TW`, `ja-JP`, `ko-KR`, `fr-FR`, `de-DE`, `es-ES`). |
| `CLOUDDIVE_SEARCH_ENGINE` | enum | `auto` | `auto`, `google`, `bing`, `duckduckgo`, `baidu`. Written to Chrome managed policy. |
| `CLOUDDIVE_CHROME_TRANSLATE` | bool | `0` | `1` / `true` enables Chrome translate prompt; `0` / `false` disables it. |

---

## 3. Network & Browser Parameters

| Variable | Type | Default | Valid Values & Security Notes |
| --- | --- | --- | --- |
| `CLOUDDIVE_PROXY` | URL | *(empty)* | `http://`, `https://`, `socks5://`, `socks5h://`. Applied to Chrome and shell tools; SOCKS5 enables DNS leak isolation (`--host-resolver-rules`). Credentials are always redacted (`***@`) in `/status` and `effectiveConfig`. |
| `CLOUDDIVE_NO_PROXY` | CSV | *(empty)* | Comma-separated hosts, domains, or CIDRs excluded from proxy (e.g. `internal.corp,10.0.0.0/8`). Automatically merged with `127.0.0.1,localhost,::1`. |
| `CLOUDDIVE_START_URL` | URL | *(empty)* | Initial `http://` or `https://` URL opened in Chrome at session start (query string redacted in `/status`). |
| `CLOUDDIVE_CHROME_EXTRA_ARGS` | flags | *(empty)* | Space-separated allowlisted safe Chrome flags (max 16 args / 512 chars), e.g. `--force-device-scale-factor=1.25 --force-dark-mode --disable-smooth-scrolling`. Shell metacharacters and security/CDP-critical flags (`--remote-debugging-*`, `--user-data-dir`, `--load-extension`, `*-cmd-prefix`, `*-launcher`, `--proxy-*`) are strictly rejected. |

---

## 4. Hardware, Profile & Streaming Parameters

CloudDive automatically classifies container resources into 4 tiers when `CLOUDDIVE_PROFILE` is unset or `auto`:

| Tier | Detected cgroup resources | Profile | Resolution | H.264 / MJPEG FPS | Chrome Renderer Limit |
| --- | --- | --- | --- | --- | --- |
| `micro` | `<= 2C` or `< 4096 MiB` | `lite` | `1280x800` | `20` / `10` | `3` |
| `lite` | `<= 4C` or `< 8192 MiB` | `lite` | `1280x800` | `20` / `10` | `4` |
| `standard` | `<= 8C` and `>= 8192 MiB` | `standard` | `1920x1080` | `30` / `12` | `0` (unlimited) |
| `performance` | `>= 16C` and `>= 16384 MiB` | `standard` | `1920x1080` | `60` / `12` | `0` (unlimited) |

| Variable | Type | Default | Valid Values & Notes |
| --- | --- | --- | --- |
| `CLOUDDIVE_PROFILE` | enum | `auto` (by tier) | `auto`, `standard`, `lite`. |
| `CLOUDDIVE_RESOLUTION` | WxH | auto by tier | `default`, `auto`, or even `WxH` (`640..3840` × `480..2160`, e.g. `1920x1080`, `1440x900`). Live-resizable under `xtigervnc`. |
| `CLOUDDIVE_FPS` | enum | `auto` | `auto`, `20`, `30`, `60`. Hot-switchable at runtime via `POST /fps` or Viewer Settings. |
| `CLOUDDIVE_QUALITY` | enum | `hd` | `sd`, `hd`, `ultra`. Controls initial streaming quality curve. |
| `CLOUDDIVE_MAX_BITRATE_KBPS` | int | `0` (auto) | `0` (automatic) or `400..50000` kbps (e.g. `2000` for constrained VPS links). |
| `CLOUDDIVE_AUDIO` | bool | `1` | `1` enables on-demand PulseAudio forwarding (0% CPU when muted/no viewers); `0` disables audio services. |
| `CLOUDDIVE_CHROME_RENDERER_LIMIT` | int | auto by tier | `0` (unlimited) or `1..16`. Sets Chrome `--renderer-process-limit`. |
| `CLOUDDIVE_DISPLAY_BACKEND` | enum | `auto` | `auto` (prefers `xtigervnc` for zero-restart live resize), `xtigervnc`, `xvfb`. |

---

## 5. Session, Control & Idle Lifecycle Parameters

| Variable | Type | Default | Valid Values & Notes |
| --- | --- | --- | --- |
| `CLOUDDIVE_AUTO_RETURN_MS` | duration | `60s` (`60000`) | Idle duration before human control automatically returns to Agent (`5s..1h`, or `0`/`off` to disable). Supports ms or units (`s`, `m`, `h`). |
| `CLOUDDIVE_SESSION_TTL_MS` | duration | `12h` | Lifetime of the HttpOnly `clouddive_viewer` session cookie (max `7d`). Also accepts legacy alias `CLOUDDIVE_VIEWER_SESSION_TTL_MS`. |
| `CLOUDDIVE_TICKET_TTL_MS` | duration | `30m` | Lifetime of signed `?ticket=` Viewer URLs (`1m..24h`). |
| `CLOUDDIVE_DESKTOP_SLEEP_MS` | duration | `30m` (Docker) / `0` | Stops X11 & Chrome after idle threshold while keeping the gateway alive (`/health` stays `200 ready: true`) and waking automatically on demand. Set `0` to disable. |
| `CLOUDDIVE_IDLE_TIMEOUT_MS` | duration | `0` (Docker) / `30m` (Codespaces) | Idle auto-shutdown timer for ephemeral cloud sandboxes (`0` disables self-shutdown). |
| `CLOUDDIVE_EPHEMERAL` | bool | `1` (Docker) / `0` | When `1`, skips remote encrypted cloud snapshot restore/upload (Standalone Docker persists `/workspace` via local Docker volume). |

---

## 6. Reverse Proxy, Embedding & Security Policy Parameters

| Variable | Type | Default | Valid Values & Notes |
| --- | --- | --- | --- |
| `CLOUDDIVE_HOST` | host | `0.0.0.0` | Gateway bind address inside the container. Map `-p 127.0.0.1:18866:18866` on the host and front with Caddy/Nginx for HTTPS. |
| `CLOUDDIVE_PORT` | int | `18866` | Gateway listening port (`1..65535`). |
| `CLOUDDIVE_TRUST_PROXY` | mode | `0` | `0` (off), `1..5` (trusted proxy hop count), `true`, `loopback`, or `private`. Enable behind Caddy/Nginx so login rate-limiting and `https` detection read forwarded headers safely. |
| `CLOUDDIVE_BASE_PATH` | path | *(empty)* | Subpath mount prefix such as `/clouddive` when sharing an existing HTTPS domain. Narrows session cookies to `Path=/clouddive`. |
| `CLOUDDIVE_EMBED_ALLOWED_ORIGINS` | CSV | *(empty)* | Comma-separated `https://` origins allowed to embed the Viewer in an `<iframe>` (updates CSP `frame-ancestors` and Origin checks). |
| `CLOUDDIVE_AGENT_POLICY` | enum | `standard` | `standard` (full API), `visual-browser` (deterministic foreground browser policy: blocks background `/web-search` & `browser(action="fetch")` and enables human pacing), `strict-gui` (read-only browser observation + real X11 `/desktop` input only). |
| `CLOUDDIVE_HUMAN_PACING` | enum | `auto` | `auto` (enabled for `visual-browser` & `strict-gui`, off for `standard`), `0`, `1`. |
| `CLOUDDIVE_HUMAN_PACING_MIN_MS` | int | `80` | Minimum pacing pause in ms (`0..2000`). |
| `CLOUDDIVE_HUMAN_PACING_MAX_MS` | int | `260` | Maximum pacing pause in ms (`min..2000`). |
| `CLOUDDIVE_AUTO_OVERLAY` | bool | `1` | `1` shows live Skydive AI cursor & callout overlays; `0` runs silently. |
| `CLOUDDIVE_HIDE_DOCK` | bool | `0` | `1` auto-hides the bottom `tint2` dock bar. |
| `CLOUDDIVE_DROP_PRIVILEGES` | bool | `0` | `1` drops desktop, Chrome, and `/exec` to non-root user via `setpriv --no-new-privs`. |
| `CLOUDDIVE_DESKTOP_USER` | string | `clouddive` | Target non-root Linux username when `CLOUDDIVE_DROP_PRIVILEGES=1`. |
| `CLOUDDIVE_ALLOW_SUDO` | bool | `0` | `0` strips sudo and enforces `--no-new-privs`; `1` retains sudo access. |

---

## 7. Webhook Notifications

CloudDive includes an optional, zero-dependency, non-blocking HTTP/HTTPS webhook notifier (`runtime/notify-webhook.mjs`) so you can route human handoff requests, built-in chat completions/errors, or lifecycle events to Slack, Discord, n8n, PagerDuty, or your own automation endpoint.

Webhook delivery runs asynchronously with bounded concurrency and per-request timeouts—unreachable or slow receivers never block gateway requests, SSE streams, or desktop actions.

| Variable | Type | Default | Valid Values & Security Notes |
| --- | --- | --- | --- |
| `CLOUDDIVE_NOTIFY_WEBHOOK` | URL | *(empty / disabled)* | Target `http://` or `https://` endpoint. Treated as sensitive: pass via container `-e` / Secrets (blocked in `/etc/clouddive/config.env`), stripped from child `/exec` & Chrome environments, and strictly redacted to `https://host/***` in `GET /status`, `clouddive doctor --json`, and logs. |
| `CLOUDDIVE_NOTIFY_EVENTS` | CSV / enum | `handoff,done,error` | Comma-separated subset of `handoff`, `done`, `error`, `control`, `sleep`, `wake`, or `all` / `off` (`none`). Allowed in `/etc/clouddive/config.env`. |
| `CLOUDDIVE_NOTIFY_SECRET` | string | *(empty)* | Optional HMAC-SHA256 signing secret. When set, every POST includes `X-CloudDive-Timestamp` and `X-CloudDive-Signature`. Pass via `-e` / Secrets only; never logged or returned in plaintext (`[REDACTED]` / `configured: true` in `effectiveConfig`). |
| `CLOUDDIVE_NOTIFY_TIMEOUT_MS` | int / duration | `5000` | Per-request POST timeout (`1000..15000` ms, or duration strings like `5s`). Allowed in `/etc/clouddive/config.env`. |

### Payload Format

Payloads contain only sanitized summary metadata (never API tokens, signed tickets, cookies, model keys, or raw URL query parameters):

```json
{
  "event": "handoff",
  "timestamp": "2026-06-01T12:00:00.000Z",
  "version": "1.0.0",
  "backend": "docker",
  "host": "desk.example.com",
  "data": {
    "reason": "handoff_callout",
    "message": "Please complete sign-in, then click Return to Agent.",
    "url": "https://accounts.example.com/login",
    "control": "user",
    "revision": 1
  }
}
```

Supported event `data` summaries:
- `handoff`: `reason`, `message`, sanitized `url` (origin + path only), `control`, `revision`
- `done`: `durationMs`, `stepsCount`, `iterations`, `reason`, `aborted`, `handoff`, `awaitingReturn`
- `error`: `durationMs`, `reason`, redacted `error` summary
- `control`: `control`, `previousOwner`, `revision`, `reason` *(opt-in via `CLOUDDIVE_NOTIFY_EVENTS`)*
- `sleep` / `wake`: `desktopSleeping`, `reason` *(opt-in via `CLOUDDIVE_NOTIFY_EVENTS`)*

### HMAC-SHA256 Signature Verification

When `CLOUDDIVE_NOTIFY_SECRET` is configured, each webhook request includes:
- `X-CloudDive-Event`: event name (`handoff`, `done`, `error`, `control`, `sleep`, `wake`, `test`)
- `X-CloudDive-Timestamp`: Unix timestamp in seconds
- `X-CloudDive-Signature`: `sha256=<hex(HMAC-SHA256(secret, "${timestamp}.${rawBody}"))>`

Example verification in Node.js:

```js
import { createHmac, timingSafeEqual } from "node:crypto";

function verifyCloudDiveWebhook(req, rawBody, secret) {
  const ts = String(req.headers["x-clouddive-timestamp"] || "");
  const sig = String(req.headers["x-clouddive-signature"] || "");
  if (!ts || !sig.startsWith("sha256=")) return false;
  const expected = `sha256=${createHmac("sha256", secret).update(`${ts}.${rawBody}`).digest("hex")}`;
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
```

### Testing Your Webhook (`POST /notify/test`)

Trigger an immediate `event: "test"` delivery via the Bearer-authenticated self-test endpoint:

```sh
curl -fsS -X POST http://127.0.0.1:18866/notify/test \
  -H "Authorization: Bearer ${CLOUDDIVE_API_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{}'
```

Example response (target URL credentials are always redacted):

```json
{
  "ok": true,
  "configured": true,
  "target": "https://hooks.example.com/***",
  "status": 200,
  "latencyMs": 42,
  "signed": true
}
```

---

## 8. Practical Examples

### Declarative Config File (`/etc/clouddive/config.env`)

Create a read-only `config.env` (never store secrets here; pass `CLOUDDIVE_API_TOKEN` via `-e` or let CloudDive auto-generate one in `/var/lib/clouddive`):

```env
CLOUDDIVE_LANG=ja_JP.UTF-8
CLOUDDIVE_TZ=Asia/Tokyo
CLOUDDIVE_VIEWER_LANG=auto
CLOUDDIVE_FPS=30
CLOUDDIVE_QUALITY=hd
CLOUDDIVE_AGENT_POLICY=visual-browser
CLOUDDIVE_CHROME_EXTRA_ARGS=--force-device-scale-factor=1.25 --force-dark-mode
CLOUDDIVE_TICKET_TTL_MS=1h
CLOUDDIVE_SESSION_TTL_MS=24h
```

Mount it read-only into Standalone Docker (explicit `-e` flags always win over `config.env`):

```sh
docker run -d --name clouddive --init --shm-size=1g \
  -p 127.0.0.1:18866:18866 \
  -v clouddive-workspace:/workspace \
  -v clouddive-state:/var/lib/clouddive \
  -v "$(pwd)/config.env:/etc/clouddive/config.env:ro" \
  ghcr.io/yuwengueen/clouddive:latest
```

### GitHub Codespaces Customization

In `.devcontainer/devcontainer.json`, add any non-secret variables under `containerEnv` (and store `CLOUDDIVE_API_TOKEN` / `CLOUDDIVE_ARCHIVE_KEY` in GitHub Codespaces Secrets):

```json
{
  "containerEnv": {
    "CLOUDDIVE_LANG": "en_US.UTF-8",
    "CLOUDDIVE_TZ": "America/New_York",
    "CLOUDDIVE_AGENT_POLICY": "visual-browser",
    "CLOUDDIVE_FPS": "auto"
  }
}
```
