# CloudDive Playbooks（`clouddive.playbook.yaml` v1）

> [English](./playbooks.md) · 简体中文

CloudDive Playbooks 使用开放、可读的 YAML 规范（`clouddive.playbook.yaml` v1）声明可复用的浏览器与桌面工作流。

开源版 CLI 零外部依赖解析并校验 Playbook，支持**单机单次执行**（`clouddive playbook validate` / `clouddive playbook run`），并通过 `try / finally` 自动清理临时文件。

## 快速上手

```sh
# 1. 离线校验 Playbook 并检查变量与兼容性提示
clouddive playbook validate examples/playbooks/web-change-check.playbook.yaml \
  --var url=https://example.com

# 2. 预演解析后的执行计划与清理路径（不发起任何网关网络请求）
clouddive playbook run examples/playbooks/web-change-check.playbook.yaml \
  --var url=https://example.com --dry-run --json

# 3. 在已配置的单机云桌面上执行一次
clouddive playbook run examples/playbooks/web-change-check.playbook.yaml \
  --var url=https://example.com
```

`clouddive playbook run` 同样支持全局参数 `--backend`、`--profile`、`--project`、`--mode`、`--timeout` 与 `--json`。

## Schema v1 速查表

### 顶层字段

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `version` | 是 | 规范版本，固定为 `"1"`（兼容整数 `1`）。 |
| `id` | 是 | 小写唯一标识（`^[a-z0-9][a-z0-9._-]{0,63}$`），如 `web-change-check`。 |
| `name` | 是 | 人类可读名称。 |
| `description` | 否 | 简短用途说明。 |
| `vars` | 否 | 变量声明，支持 `{ default?, required?: bool, description? }` 或简写标量默认值；所有字符串参数均支持 `{{var_name}}` 递归模板替换。缺失必填变量或出现未声明/未解析占位符时明确报错。 |
| `mount` | 否 | 单机前置节拍与依赖提示：`step_delay_ms`（`0`–`60000`）与可选 `packages` 列表。 |
| `steps` | 是 | 非空步骤列表，每步支持 `id`、`name`、`when`、`action` 及对应参数。 |
| `unmount` | 否 | 退出清理配置：`cleanup_paths`（仅允许 `/workspace/` 下的安全子路径）。 |

### 开源单机支持的步骤动作（`action`）

| `action` | 网关映射 | 关键参数 |
| --- | --- | --- |
| `open_url` | `POST /browser` (`open`) | `url`（必填）、`wait_until`、`new_tab` |
| `browser` | `POST /browser` | `operation`（或 `browser_action`，如 `read`、`snapshot`、`click`、`fill`、`type`、`press`、`scroll`、`wait`、`screenshot`）及透传参数 |
| `browser_batch` | `POST /browser` (`batch`) | `steps`（或 `actions`）非空列表 |
| `desktop` | `POST /desktop` | `operation`（或 `desktop_action`，如 `screenshot`、`click`、`type`、`key`）及透传参数 |
| `exec` | `POST /exec` | `command`（必填）、`cwd`（默认 `/workspace`）、`timeout_ms` |
| `handoff` | 5 秒人工接管 | `message`、`title`、`url`、`open_viewer`（`none` / `window` / `orca-tab` 或布尔值）、`wait`（默认 `true`）、`timeout`（秒） |
| `wait` | 本地等待 | `ms`（或 `duration_ms`，`0`–`300000`） |
| `extract` | `POST /browser` (`read` + 可选 `screenshot`) | `max_chars`（默认 `4000`）、`screenshot`、`save_to`（`/workspace/...`）、`screenshot_to`（`/workspace/...`）、`detect_login_redirect`、`login_url_patterns` |

### 条件步骤（`when`）

步骤可按已声明变量或前序步骤输出决定是否执行：

- `when: steps.check_session.redirected_to_login`
- `when: !steps.check_session.logged_in`
- `when: vars.mode == "review"`

## `try / finally` 安全清理规则（`unmount.cleanup_paths`）

执行 `clouddive playbook run` 时，整个步骤循环由 `try / finally` 包裹：无论步骤正常完成、报错异常还是被 `Ctrl+C` 中断，都会自动清理 `unmount.cleanup_paths` 指定的临时路径。

为杜绝路径穿越与误删，所有 `unmount.cleanup_paths`、`extract.save_to` 与 `extract.screenshot_to` 均在校验阶段强制检查：

- 仅允许 `/workspace/` 下的非根目录子路径（如 `tmp/check.png` 会自动归约为 `/workspace/tmp/check.png`）；
- 严格拒绝包含 `..`、`/`、`/workspace` 根本身、`/etc`、`/var/lib/clouddive`、通配符（`*`、`?`、`[`）或 shell 元字符的路径；
- `--dry-run` 下仅校验并展示待清理路径，不真正删除文件。

## 内置开源示例

1. **[`web-change-check.playbook.yaml`](../examples/playbooks/web-change-check.playbook.yaml)** — 打开 `{{url}}`，提取正文摘要与截屏写入 `/workspace/tmp/`，步间遵循 `mount.step_delay_ms`，退出时自动清理临时产物。
2. **[`session-health-check.playbook.yaml`](../examples/playbooks/session-health-check.playbook.yaml)** — 打开 `{{url}}` 检查登录态，识别到跳回登录页时自动触发 5 秒 Live Viewer `handoff` 人工登录接管。
3. **[`social-draft-with-handoff.playbook.yaml`](../examples/playbooks/social-draft-with-handoff.playbook.yaml)** — 打开 `{{compose_url}}` 填入 `{{text}}` 草稿后立即暂停触发 `handoff`，由本人核对后亲自点击发布，绝不自动发布。

## 与 Self-Hosted Team / Scale 无缝互通

同一份 `clouddive.playbook.yaml` 无需修改即可从开源单机 CLI 平滑迁移到 Self-Hosted Team / Scale 平台。

当文件中包含平台级治理字段（`approval_gate`、`rate_limit`、`fleet_tags`、`vault_domains`、`run_playbook`、`schedule`、`cron`）时，`clouddive playbook validate` **不会报错崩溃**，而是输出清晰的兼容性 `warnings`：

- `approval_gate`：在 Self-Hosted Team / Scale 平台作为审批流生效；在单机 CLI 模式下，`approval_gate` 步骤自动降级为手动 `handoff`，治理修饰字段则跳过并提示。
- `rate_limit`、`fleet_tags`、`vault_domains`、`run_playbook`、`schedule`、`cron`：在 Self-Hosted Team / Scale 平台生效；单机 CLI 模式下安全跳过并给出明确说明。

完整版本对比与授权见 [clouddive.app/#pricing](https://clouddive.app/#pricing)。
