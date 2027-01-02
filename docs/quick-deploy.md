[Back to README](../README.md) · [Configuration Reference](./CONFIGURATION.md)

# CloudDive Quick Deploy Guide (Self-Hosted Panels & Docker Compose)

Deploy CloudDive on any VPS, home server, or NAS in under a minute using a single pre-built container image (`ghcr.io/yuwengueen/clouddive:latest`) — no `git clone` or local build required.

---

## Standard Copy-Paste `docker-compose.yml`

Paste this template into **Portainer, Coolify, Dokploy, CasaOS, 1Panel**, or any Docker Compose host:

```yaml
services:
  clouddive:
    image: ghcr.io/yuwengueen/clouddive:latest
    container_name: clouddive
    init: true
    restart: unless-stopped
    shm_size: 1gb
    ports:
      # Change to "18866:18866" if your panel exposes ports directly on the host network
      - "127.0.0.1:18866:18866"
    environment:
      CLOUDDIVE_BACKEND: "docker"
      CLOUDDIVE_EPHEMERAL: "1"
      # Optional: leave blank to auto-generate a strong token in /var/lib/clouddive
      # CLOUDDIVE_API_TOKEN: "replace-with-a-random-string-at-least-16-chars"

      # Language & timezone (8 built-in locales: en, zh, zh-TW, ja, ko, fr, de, es)
      # CLOUDDIVE_LANG: "en_US.UTF-8"
      # CLOUDDIVE_TZ: "UTC"

      # Idle sleep: default 30m saves ~90% RAM and wakes in seconds; set "0" for 24/7 always-on
      # CLOUDDIVE_DESKTOP_SLEEP_MS: "30m"

      # Reverse proxy settings (uncomment when serving behind HTTPS / a subpath)
      # CLOUDDIVE_TRUST_PROXY: "1"
      # CLOUDDIVE_BASE_PATH: "/clouddive"

      # Optional webhook notifications (Slack / Discord / n8n / custom HTTP endpoint)
      # CLOUDDIVE_NOTIFY_WEBHOOK: "https://hooks.example.com/your-webhook"
      # CLOUDDIVE_NOTIFY_EVENTS: "handoff,done,error"
      # CLOUDDIVE_NOTIFY_SECRET: "your-hmac-signing-secret"
    volumes:
      - clouddive-workspace:/workspace
      - clouddive-state:/var/lib/clouddive
    healthcheck:
      test: ["CMD-SHELL", "curl --noproxy '*' -fsS http://127.0.0.1:18866/health | grep -q '\"ready\":true'"]
      interval: 10s
      timeout: 5s
      retries: 18
      start_period: 25s

volumes:
  clouddive-workspace:
  clouddive-state:
```

> **Note on named volumes:** `clouddive-workspace` keeps your browser logins, downloads, and files across upgrades; `clouddive-state` keeps your auto-generated API token and runtime locale settings safely outside `/workspace`.

---

## 5 Self-Hosted Panel Quick Guides

### 1. Portainer

1. Open Portainer and go to **Stacks → Add stack**.
2. Name the stack `clouddive`, paste the `docker-compose.yml` above into the **Web editor**, and uncomment any optional env vars you want (such as `CLOUDDIVE_LANG`, `CLOUDDIVE_TZ`, or `CLOUDDIVE_TRUST_PROXY=1`).
3. Click **Deploy the stack**, then mint your Viewer link (see **Get Your First Viewer Link** below).

### 2. Coolify

1. Open your project in Coolify and click **Add Resource → Docker Compose Empty**.
2. Paste the `docker-compose.yml` above (you can remove the `ports:` block so Coolify's built-in proxy routes directly to container port `18866`), set `CLOUDDIVE_TRUST_PROXY: "1"`, and bind your custom domain (`https://desk.example.com`) with HTTPS enabled.
3. Click **Deploy**, wait for the health check to turn green, and generate your Viewer link with `--url https://desk.example.com`.

### 3. Dokploy

1. Inside a Dokploy project, click **Create Service → Compose** and name it `clouddive`.
2. Paste the `docker-compose.yml` above in the **General / Compose** editor, set `CLOUDDIVE_TRUST_PROXY: "1"`, and under **Domains** add your domain pointing to service `clouddive` on port `18866` with HTTPS enabled.
3. Click **Deploy**, wait for status **Running**, and mint your Viewer link with `--url https://desk.example.com`.

### 4. CasaOS

1. Open CasaOS, go to **App Store → Custom Install** (top right) → **Import**.
2. Paste the `docker-compose.yml` above into the **Docker Compose** tab (change `127.0.0.1:18866:18866` to `18866:18866` if accessing from another device on your LAN) and click **Submit**.
3. Review the port and volume mappings and click **Install**.

### 5. 1Panel

1. Open 1Panel and navigate to **Containers → Compose → Create Compose**.
2. Name it `clouddive`, paste the `docker-compose.yml` above, set `CLOUDDIVE_TRUST_PROXY: "1"`, and click **Confirm** to start the container.
3. In **Websites → Create Website → Reverse Proxy**, bind your HTTPS domain to `http://127.0.0.1:18866` (keep WebSocket upgrade enabled and disable response buffering so live video and SSE events stream smoothly).

---

## Interactive CLI Wizard (Local Clone)

If you prefer managing Docker Compose from your terminal, clone the repository and run the guided deploy helper:

```sh
git clone https://github.com/yuwenGueen/clouddive.git
cd clouddive
./docker/deploy.sh up
```

`deploy.sh` automatically creates a `0600` `.env` file, auto-detects CPU/RAM for resource limits, pulls `ghcr.io/yuwengueen/clouddive:latest`, waits for `/health`, and prints a ready-to-open Viewer link. Use `./docker/deploy.sh viewer`, `./docker/deploy.sh rotate-token`, or `./docker/deploy.sh update` anytime.

---

## Get Your First Viewer Link

After the container is healthy, mint a 30-minute signed Viewer link (works in every panel's container terminal or via SSH):

```sh
# Localhost access
docker exec clouddive clouddive-viewer

# Behind your own HTTPS domain (recommended for remote access)
docker exec clouddive clouddive-viewer --url https://your-domain.com
```

To connect your AI agent (Claude Code, Cursor, Codex, OpenClaw, or n8n) via CLI & MCP:

```sh
clouddive init --backend docker --docker-url https://your-domain.com --api-token "<your-token>"
clouddive doctor
```

---

## HTTPS Reverse Proxy Tips

- **Why HTTPS matters:** Modern browsers unlock hardware-accelerated WebCodecs H.264 streaming only on `https://` or `localhost`. Serving CloudDive behind HTTPS gives you smooth low-bandwidth video instead of plain-HTTP fallback.
- **Set `CLOUDDIVE_TRUST_PROXY=1`** whenever CloudDive sits behind Caddy, Nginx, Traefik, Coolify, Dokploy, or 1Panel so forwarded `https` headers and login rate-limiting work accurately.
- **Subpath hosting:** To share an existing domain (for example `https://example.com/clouddive`), set both `CLOUDDIVE_TRUST_PROXY=1` and `CLOUDDIVE_BASE_PATH=/clouddive`.
- **Ready-to-use templates:** See [`docker/Caddyfile.example`](../docker/Caddyfile.example) and [`docker/nginx.conf.example`](../docker/nginx.conf.example) for complete WebSocket + unbuffered SSE reverse proxy configs.

---

## Optional: 24/7 Always-On & Webhook Notifications

- **24/7 Always-On Mode:** By default, CloudDive puts the desktop and Chrome to sleep after `30m` of inactivity (`CLOUDDIVE_DESKTOP_SLEEP_MS=30m`), saving ~90% RAM while waking automatically in seconds when you or your agent reconnect. To keep Chrome and desktop processes running 24/7 without sleeping, set:
  ```yaml
  CLOUDDIVE_DESKTOP_SLEEP_MS: "0"
  ```
- **Webhook Notifications:** Set `CLOUDDIVE_NOTIFY_WEBHOOK` (and optional `CLOUDDIVE_NOTIFY_EVENTS` / `CLOUDDIVE_NOTIFY_SECRET`) to receive non-blocking JSON alerts in Slack, Discord, n8n, or your own server whenever a human handoff, chat completion, or error occurs. See [Configuration Reference](./CONFIGURATION.md) for payload schemas, HMAC-SHA256 verification, and `POST /notify/test`.
