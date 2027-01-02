# CloudDive Playbooks (`clouddive.playbook.yaml` v1)

> English · [简体中文](./playbooks.zh-CN.md)

CloudDive Playbooks define repeatable browser and desktop workflows in a portable, human-readable YAML file (`clouddive.playbook.yaml` v1).

The open-source CLI runs any v1 Playbook **once on a single host** (`clouddive playbook validate` / `clouddive playbook run`) with zero external Python dependencies and automatic `try / finally` workspace cleanup.

## Quick Start

```sh
# 1. Validate a playbook and resolve variables offline
clouddive playbook validate examples/playbooks/web-change-check.playbook.yaml \
  --var url=https://example.com

# 2. Preview the resolved execution plan and cleanup paths (zero gateway calls)
clouddive playbook run examples/playbooks/web-change-check.playbook.yaml \
  --var url=https://example.com --dry-run --json

# 3. Execute once on your configured single-host desktop
clouddive playbook run examples/playbooks/web-change-check.playbook.yaml \
  --var url=https://example.com
```

Global routing flags (`--backend`, `--profile`, `--project`, `--mode`, `--timeout`, `--json`) work with `clouddive playbook run` just like other CLI commands.

## Schema v1 Reference

### Top-Level Fields

| Field | Required | Description |
| --- | --- | --- |
| `version` | Yes | Schema version. Must be `"1"` (or integer `1`). |
| `id` | Yes | Lowercase slug (`^[a-z0-9][a-z0-9._-]{0,63}$`), e.g. `web-change-check`. |
| `name` | Yes | Human-readable display name. |
| `description` | No | Short summary of what the workflow does. |
| `vars` | No | Declared variables: `{ default?, required?: bool, description? }` or scalar shorthand. Substituted recursively across string parameters via `{{var_name}}`. |
| `mount` | No | Single-host pre-run pacing and hints: `step_delay_ms` (`0`–`60000`) and optional `packages` list. |
| `steps` | Yes | Non-empty ordered list of steps (`id`, `name`, `when`, `action`, and action parameters). |
| `unmount` | No | Post-run cleanup: `cleanup_paths` (list of container paths strictly inside `/workspace/`). |

### Supported Open-Source Step Actions

| Action | Gateway Mapping | Key Parameters |
| --- | --- | --- |
| `open_url` | `POST /browser` (`open`) | `url` (required), `wait_until`, `new_tab` |
| `browser` | `POST /browser` | `operation` (or `browser_action`, e.g. `read`, `snapshot`, `click`, `fill`, `type`, `press`, `scroll`, `wait`, `screenshot`) + action parameters |
| `browser_batch` | `POST /browser` (`batch`) | `steps` (or `actions`) non-empty list |
| `desktop` | `POST /desktop` | `operation` (or `desktop_action`, e.g. `screenshot`, `click`, `type`, `key`) + action parameters |
| `exec` | `POST /exec` | `command` (required), `cwd` (default `/workspace`), `timeout_ms` |
| `handoff` | 5-second human takeover | `message`, `title`, `url`, `open_viewer` (`none` / `window` / `orca-tab` or bool), `wait` (default `true`), `timeout` (seconds) |
| `wait` | Local sleep | `ms` (or `duration_ms`, `0`–`300000`) |
| `extract` | `POST /browser` (`read` + optional `screenshot`) | `max_chars` (default `4000`), `screenshot`, `save_to` (`/workspace/...`), `screenshot_to` (`/workspace/...`), `detect_login_redirect`, `login_url_patterns` |

### Conditional Steps (`when`)

Each step may specify `when` using declared variables or prior step outputs:

- `when: steps.check_session.redirected_to_login`
- `when: !steps.check_session.logged_in`
- `when: vars.mode == "review"`

## Safe `try / finally` Cleanup (`unmount.cleanup_paths`)

When `unmount.cleanup_paths` is set, `clouddive playbook run` wraps execution in a `try / finally` block so temporary files are removed whether steps succeed, fail, or are interrupted (`Ctrl+C`).

To prevent accidental deletion or path traversal, every path in `unmount.cleanup_paths`, `extract.save_to`, and `extract.screenshot_to` is strictly validated before execution:

- Only non-root subpaths inside `/workspace/` are allowed (relative paths like `tmp/check.png` normalize to `/workspace/tmp/check.png`).
- Any path containing `..`, `/`, `/workspace` itself, `/etc`, `/var/lib/clouddive`, wildcards (`*`, `?`, `[`), or shell metacharacters is rejected during validation.
- Under `--dry-run`, cleanup paths are validated and previewed without deleting anything.

## Included Open-Source Examples

1. **[`web-change-check.playbook.yaml`](../examples/playbooks/web-change-check.playbook.yaml)** — Opens `{{url}}`, captures a text summary and screenshot under `/workspace/tmp/`, waits `mount.step_delay_ms` between steps, and cleans up temporary files in `finally`.
2. **[`session-health-check.playbook.yaml`](../examples/playbooks/session-health-check.playbook.yaml)** — Opens `{{url}}`, checks whether the page redirected to a sign-in screen, and automatically triggers a 5-second Live Viewer `handoff` when login is required.
3. **[`social-draft-with-handoff.playbook.yaml`](../examples/playbooks/social-draft-with-handoff.playbook.yaml)** — Opens `{{compose_url}}`, prefills `{{text}}` into the draft editor, and pauses immediately for you to review and click Publish yourself.

## Portable Between Community CLI and Self-Hosted Team / Scale

The same `clouddive.playbook.yaml` file works unchanged across Community (MIT) and Self-Hosted Team / Scale.

If a playbook contains team-governance fields — `approval_gate`, `rate_limit`, `fleet_tags`, `vault_domains`, `run_playbook`, `schedule`, or `cron` — `clouddive playbook validate` **does not fail**. Instead, it reports structured compatibility warnings:

- `approval_gate` runs as a Slack / Discord / console approval flow on Self-Hosted Team / Scale, and degrades gracefully to a manual `handoff` (for `approval_gate` steps) or is skipped with a warning on single-host CLI.
- `rate_limit`, `fleet_tags`, `vault_domains`, `run_playbook`, `schedule`, and `cron` are enforced on Self-Hosted Team / Scale and safely skipped with clear notices on single-host CLI.

Compare editions and licensing at [clouddive.app/#pricing](https://clouddive.app/#pricing).
