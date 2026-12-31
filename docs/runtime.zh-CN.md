[返回首页](../README.zh-CN.md) · [English](runtime.md)

## 实时语音 + 视觉副驾驶（4+1 路纯 WebSocket，支持手机直开）

CloudDive 内置共享多厂商实时语音+视觉引擎，支持两种使用模式，按你的隐私与设备习惯任选（也可同时使用）：

### 支持的 5 路纯 WebSocket 厂商

| 厂商 ID | 平台与网络 | 默认模型 | 环境变量 | 默认音色 | 采样率（入 / 出） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`qwen`** | 阿里云百炼 通义千问 Qwen-Omni-Realtime（**国内直连**） | `qwen3.8-omni-flash-realtime` | `DASHSCOPE_API_KEY` | `Tina` | 16kHz / 24kHz |
| **`glm`** | 智谱 AI GLM-Realtime（**国内直连**） | `glm-realtime-air` | `ZHIPU_API_KEY` | `tongtong` | 16kHz / 24kHz |
| **`gemini`** | Google Gemini 4 Live（v1beta BidiGenerateContent） | `gemini-4-live` | `GEMINI_API_KEY` | `Aoede` | 16kHz / 24kHz |
| **`openai`** | OpenAI Realtime API（兼容 GA & Beta 事件） | `gpt-realtime` | `OPENAI_API_KEY` | `alloy` | 24kHz / 24kHz |
| **`custom`** | 任意兼容 OpenAI Realtime 协议的自定义端点 | `CLOUDDIVE_LIVE_MODEL` | `CLOUDDIVE_LIVE_WS_URL` + 可选 `CLOUDDIVE_LIVE_API_KEY` | `alloy` | 24kHz / 24kHz |

> **关于火山引擎豆包 SeedRealtime 的调研说明**：经核查官方实时对话文档，其 WebSocket 通道采用自定义二进制协议帧与多组应用鉴权头，且主要面向纯语音对话，多模态实时视频流仍强依赖重型 RTC SDK。为保持 CloudDive 零重依赖与极简镜像体积，暂未强塞 RTC SDK，优先原生支持上述 5 路轻量纯 WebSocket 实时多模态协议。

### 一键语音配置向导：`clouddive live setup`

直接运行 3 步交互向导（或非交互参数）即可一次性完成 **本机 (`local`)**、**云端内嵌 (`cloud`)** 或 **双端 (`both`)** 语音配置，全程隐藏输入且 stdout/JSON 绝不回显任何密钥明文：

```bash
# 交互式 3 步向导（TTY）：
#   1) 展示 4+1 厂商（标明中国大陆直连推荐阿里云百炼 Qwen 3.8、海外推荐 Google Gemini 4 Live）及各家官方 API Key 直达链接
#   2) 确认默认音色/模型并通过 getpass 隐藏输入密钥（支持直接回车跳过仅输出指引）
#   3) 按 target 落地：无损更新本机 config.env & 0600 secrets.env，并输出 CNB 占位符 YAML / GitHub `gh secret set` 指引
clouddive live setup

# 非交互脚本化配置（密钥经 stdin 管道传入，绝不留在命令行参数与历史记录中）
printf '%s' "$DASHSCOPE_API_KEY" | clouddive live setup --provider qwen --voice Tina --target both --api-key-stdin --json

# GitHub Codespaces 后端：通过 `gh secret set --app codespaces --repo <repo>` 的 stdin 管道一键安全同步云端密钥
printf '%s' "$GEMINI_API_KEY" | clouddive live setup --backend github --provider gemini --target both --api-key-stdin --sync-github

# 随时用只读体检核查语音配置（非阻塞：未配置记为 info，绝不影响纯云桌面体检通过）
clouddive doctor --json
```

### 麦克风与操作回执

- Mac 优先使用内置麦克风并避开 iPhone 连续互通麦克风。首次打开新子域名（权限为 `prompt` 且设备名未解锁）时正常弹出浏览器授权框，授权后立刻锁定非 iPhone 的 Mac 内置麦克风（若初始轨道误落到 iPhone 立即停轨重选）。仅在网站权限被阻止（`denied`）时提示点「复制设置地址」去 Chrome 设置改为允许；回到页面自动重检，收到真实音频后才显示「聆听中」。可手选其他本地输入，选择只保存在当前网站。静音会释放麦克风。
- 云端和本机窗口都会单独显示工具执行状态。工具报错会立刻回传给模型，便于在多步任务中自然说明并换方法纠错；仅在用户接管（`409/125` handoff）时停止同轮后续调用。页面跳转导致只读查询失败时可自动重试一次。执行回执只代表该步骤的结果，请以页面确认最终业务状态。
- 千问报告 300 秒无响应时进入休眠。未静音时网页仍在本地检测声音，可以开口、输入文字或点「继续」建立新会话。停止语音可完全关闭麦克风。重连不回放旧操作，图片解码异常时会暂时切换为纯语音。

### 模式一：云端内置语音（推荐，电脑与 iPhone Safari 同一链接直接点 🎙️）

1. 运行 `clouddive live setup --target cloud`（或 `both`），按当前后端自动拿到精确的 **CNB 密钥文件直达链接与占位符 YAML 模板**（自动感知 `CLOUDDIVE_SECRETS_REPO` 与 `CLOUDDIVE_SECRETS_FILE`）或通过 `--sync-github` 同步 **GitHub Codespaces Secrets**；也可参考 [`template/secrets.example.yml`](../template/secrets.example.yml) 手动填写。
2. 唤醒云桌面后，无论在电脑浏览器、Orca 内嵌分屏页还是 **iPhone Safari** 打开同一个 `clouddive viewer` 链接：
   - 顶部 HUD 与手机底部快捷栏会自动出现 **🎙️ 语音** 按钮与厂商切换下拉框；
   - 点击 **🎙️ 语音** 即在用户点击手势内同步解锁音频上下文（深度适配 iOS Safari `AudioWorklet` + `ScriptProcessorNode` 自动降级），立即开始边看画面边说话指挥 AI 操作浏览器/桌面；
   - 对话中随时可在下拉框切换厂商（例如从 `qwen` 切到 `glm` 或 `gemini`），自动无缝重连并适配采样率；
   - 说话打断模型（VAD `interrupted`）瞬间清空音频播放队列；活跃语音交互期间自动续命防闲置误关机；
   - 所有实时模型 Key 仅由 `:18866` 网关进程在内存中用于建立出站 WSS，向 `/exec` 终端、Chrome 与全部桌面子进程派发前**强制剥离**，云端终端与网页绝对不可见。

#### 语音会话调试

实时语音内存脱敏调试记录现已**默认开启**（如需默认关闭，可在容器或本机设置环境变量 `CLOUDDIVE_LIVE_DEBUG=0` / `false` / `no` / `off`）。建立语音连接后，Viewer 与本机面板中的「调试日志」会自动同步为勾选态；你可随时取消勾选停止当前会话记录，或在断开前点击「导出本次」「清空本次」。记录包含可用的转写、文字指令、模型回复（`blocked` 表示被网关拦截）、工具调用摘要、耗时与失败类别；全程严格仅驻留进程内存——绝不输出到 stdout、绝不落盘到 `/workspace`、绝不进入加密存档——不含原始音视频、工具输入值或完整网页，并经 `redactText` / `safeArgs` 自动脱敏。分享导出文件前请复核内容。

在云端网关上可通过 `clouddive live debug` 查看或控制实时语音调试日志（需网关 Bearer 鉴权；原 `clouddive logs --voice ...` 继续兼容保留）：

```bash
# 打印最近 100 条脱敏文本时间线（默认动作 show）
clouddive [--project <服务>] [--profile <bot>] live debug
clouddive live debug show --limit 200 --session <ID> --json

# 查询状态、开启/预约记录、关闭当前在线会话记录、清空内存缓存
clouddive live debug status [--json]
clouddive live debug on
clouddive live debug off
clouddive live debug clear
```

单次会话最长记录 30 分钟，进程内存中最多保留 60 分钟且跨会话上限 600 条，服务重启即清空。

### 模式二：本机 `clouddive live`（Key 严格留在本机 `127.0.0.1`）

如果你希望模型 API Key 完全不放进云端密钥仓、只保留在自己电脑内存中，先跑一次 `clouddive live setup --target local`，之后直接运行 `clouddive live` 即可自动加载当前有效 `config.env` / `secrets.env` 中的 `CLOUDDIVE_LIVE_*` 与对应厂商 Key（当前 shell 显式环境变量与命令行参数始终优先于文件）：

```bash
# 1. 一次配置（无损写入本机 config.env 与 0600 secrets.env，保留原有全部 Token）
clouddive live setup --target local

# 2. 直接启动（自动继承已保存的厂商、音色与本机 Key）
clouddive live --window

# 也可随时通过环境变量或命令行参数临时覆盖：
clouddive live --provider glm --window
clouddive live --provider gemini --voice Aoede --window
clouddive live --provider custom --ws-url "wss://your-host/v1/realtime" --model "your-model" --window
```

本机启动 `http://127.0.0.1:18867` 双栏界面（未显式指定 `--port` 且 `18867` 被占用时，自动顺序探测 `18868..18920` 空闲端口并在 stderr 打印实际端口；显式 `--port` 冲突时明确报错）：左侧嵌入 `?embed=1` 云桌面，右侧支持厂商下拉热切换、麦克风采集、文字指令与实时工具日志。

---

## 容器运行参数、3 层静默标注、轻工具抽屉与临时嵌入模式

### 容器环境变量参数化

| 环境变量 | 默认值 | 说明与安全约束 |
| :--- | :--- | :--- |
| `CLOUDDIVE_EPHEMERAL` | `0` | 设为 `1`/`true`/`yes`/`on` 启用原生临时/嵌入式模式：仍强制校验 `CLOUDDIVE_API_TOKEN`（网关不裸奔），跳过 `CLOUDDIVE_ARCHIVE_KEY` 与 `CNB_TOKEN`/`GITHUB_TOKEN` 检查及远端恢复；`POST /save`、闲置自动关机存档与 `endstage-save.sh` 安全跳过上传并返回 `{"ok":true,"skipped":true,"reason":"ephemeral"}`。 |
| `CLOUDDIVE_AUTO_OVERLAY` | `1` | 设为 `0`/`false`/`off`/`none` 关闭 `/browser` 与 `/desktop` 的自动弹字、AI 光标与目标高亮框，但完整保留显式 `POST /overlay` 与 `handoff` 警告条；支持运行期通过 `POST /viewer/preferences` 热切换。 |
| `CLOUDDIVE_AUTO_RETURN_MS` | `60000` | 人工接管态下无键鼠操作自动交还控制权给 AI 的阈值毫秒数（默认 60s；设为 `0`/`off`/`false` 关闭，正数钳位于 `5000..3600000`）；外部 `clouddive handoff` 等待期间（`waitingCount > 0`）绝不生效，支持运行期在 Viewer「设置」或经 `POST /viewer/preferences` 热切换。 |
| `CLOUDDIVE_HIDE_DOCK` | `0` | 默认桌面配备居中自适应宽度的现代深色半透明圆角浮空 Dock（`tint2rc`，`rounded = 14`、`panel_shrink = 1`，绝不覆盖用户已持久化的自定义配置）；设为 `1`/`true`/`yes`/`on` 启动时无损更新为 `autohide = 1`（设为 `0` 恢复 `autohide = 0`）。 |
| `CLOUDDIVE_TZ` / `TZ` | *（UTC）* | 严格校验合法 IANA 时区（如 `Asia/Shanghai`、`America/New_York`、`UTC`）并透传至桌面会话、`/exec` 与 Chrome；非法字符串自动忽略。 |
| `CLOUDDIVE_LANG` | *（自动）* | CNB 或 `Asia/Shanghai` 时区默认使用 `zh_CN.UTF-8` / `zh-CN`，Codespaces 和其他环境默认使用 `en_US.UTF-8` / `en-US`。显式指定区域设置或语言标签可覆盖桌面 `LANG` 和 Chrome `--lang`，会话会清除 `LC_ALL`。 |
| `CLOUDDIVE_SEARCH_ENGINE` | `auto` | Chrome 地址栏搜索与联想建议，可选 `auto`、`baidu`、`bing`、`google`、`duckduckgo`。除 Codespaces 外，`auto` 在 CNB 或 `Asia/Shanghai`、`Asia/Chongqing`、`Asia/Harbin`、`Asia/Urumqi`、`PRC` 时区选择百度，其余情况选择 Google。 |
| `CLOUDDIVE_CHROME_TRANSLATE` | `0` | 设为 `1` 允许 Chrome 提示翻译网页。 |
| `CLOUDDIVE_PROXY` | *（空）* | 校验 `http://`、`https://`、`socks5://`、`socks5h://`（防参数注入），透传至 Chrome（`--proxy-server=` + 回环绕过 `127.0.0.1;localhost;::1`）及必要代理变量；使用 `socks5://` / `socks5h://` 时自动为 Chrome 补加 `--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1, EXCLUDE localhost` 实现 DNS 防泄漏（不影响 HTTP/HTTPS 及直连）。任何日志、`/status`、`/viewer/state` 强制脱敏为 `scheme://***@host:port`。 |
| `CLOUDDIVE_CDP_IDLE_DETACH_MS` | `45000` | 人工接管 / `handoff` 或浏览器空闲超过该毫秒数且无在途请求时，自动调用 `browser.detach` 释放 Playwright CDP 连接（绝不关闭 Chrome；`0`/`off` 关闭空闲断开；下次调用毫秒无缝重连）。 |
| `CLOUDDIVE_DISPLAY_BACKEND` | `auto` | 显示服务后端：`auto`（默认优先 `Xtigervnc`，单进程监听 `:99` 与本地回环 RFB `:5900` 并支持 `xrandr` 无重启热切分辨率，不可用时自动退回 `Xvfb + x11vnc`）、`xtigervnc` 或 `xvfb`。热切路由为 `POST /viewer/resolution`（Viewer 鉴权）与 `POST /resolution`（Bearer 鉴权）；`xvfb` 下优雅返回 `501` 与 `restartRequired: true`。 |
| `CLOUDDIVE_DROP_PRIVILEGES` | `0` | 可选非 root 降权加固：设为 `1` 且容器以 root 启动时，通过 `setpriv` 将 X Server、D-Bus、PulseAudio、Openbox/tint2/fcitx5、Chrome、websockify、automation daemon 与 `/exec`、`/viewer/exec`、`xclip`、`xdotool`、`xrandr`、`ffmpeg` 子进程降权至 `CLOUDDIVE_DESKTOP_USER` 运行；默认 `0` 保证现有 CNB / Codespaces / DinD 场景零回归。 |
| `CLOUDDIVE_DESKTOP_USER` | `clouddive` | 开启降权后的目标非 root Linux 用户名（镜像已预建 uid `1000` `clouddive`、`/home/clouddive`、`/bin/bash`），严格正则校验。 |
| `CLOUDDIVE_ALLOW_SUDO` | `0` | 为 `0` 且开启降权时，降权执行附带 `setpriv --no-new-privs` 锁死 setuid 提权，并清理该用户的 sudoers 授权。 |
| `CLOUDDIVE_AUDIO` | `1` | 幂等启动 headless PulseAudio 与虚拟声卡 `clouddive_sink`（导出无敏 `PULSE_SERVER` / `PULSE_SINK`），支持按需通过 `WSS /viewer/audio` 回传声音（分片时长可通过 `CLOUDDIVE_AUDIO_FRAGMENT_MS` 调整，默认 `40` ms）并在 PulseAudio 断开或 `ffmpeg` 异常退出时自动触发带冷却节流的 `ensure-audio` 自愈重连；同时提供轻量节流有声状态探测（检查 `clouddive_sink` 运行态及活跃未静音 `sink-input`，透传 `audioPlaying` / `audio.playing` 到 `/health`、`/status`、`/viewer/state` 与 SSE `audio_state`；零观看者不启动 `ffmpeg`，0% 额外 CPU）；设为 `0`/`false`/`off` 可关闭。 |
| `CLOUDDIVE_LIVE_DEBUG` | `1` | 默认为每个新实时语音会话开启纯内存脱敏调试记录（上限 600 条、单次 30 分钟 / 保留 60 分钟，绝不写 stdout、不落盘 `/workspace`、不进加密存档）；设为 `0`/`false`/`no`/`off` 可关闭默认记录。 |
| `SEARXNG_URL` / `TAVILY_API_KEY` | *（空）* | `POST /web-search`（`clouddive search`、MCP `clouddive_web_search` 与实时语音 `web_search`）的可选上游搜索源，按 `SEARXNG_URL` → `TAVILY_API_KEY` → 零配置国内直连 Bing（`cn.bing.com`）→ `www.bing.com` 自动降级；`TAVILY_API_KEY` 经 `env-policy.mjs` 强制剥离，不进桌面与 `/exec` 子进程。 |
| `CLOUDDIVE_CHAT_*` / `OPENAI_BASE_URL` | *（自动）* | Viewer 内置「AI 对话」独立配置与密钥环境变量（`CLOUDDIVE_CHAT_PROVIDER`、`CLOUDDIVE_CHAT_API_KEY`、`CLOUDDIVE_CHAT_BASE_URL`、`CLOUDDIVE_CHAT_MODEL`、`CLOUDDIVE_CHAT_VISION_MODEL`、`CLOUDDIVE_CHAT_SECRETS_REPO`、`CLOUDDIVE_CHAT_SECRETS_FILE`），优先级：内存覆盖 > `CLOUDDIVE_CHAT_*` > 外部通用 LLM Key（`DASHSCOPE_API_KEY` / `DEEPSEEK_API_KEY` / `ARK_API_KEY` / `ZHIPU_API_KEY` / `OPENAI_API_KEY` / `GEMINI_API_KEY` / `OPENROUTER_API_KEY`）；同时兼容标准 `OPENAI_BASE_URL` / `OPENAI_API_BASE`（仅允许 `http://`/`https://` 且自动脱敏 userinfo）作为 `openai` 默认 `baseUrl`（支持本地回环 `127.0.0.1`/`localhost` 无鉴权 LiteLLM / One-API / Ollama 网关自动发现）；敏感密钥已完整纳入 `env-policy.mjs` 剥离列表，桌面 Chrome、终端、`/exec`、`/viewer/exec` 均读不到，绝不落盘 `/workspace` 或进 Release。 |
| `CLOUDDIVE_KEEP_ALIVE` / `CLOUDDIVE_IDLE_SHUTDOWN` | `30m` / `1` | `CLOUDDIVE_KEEP_ALIVE` 支持时长字符串（`30m`、`1h`、`2h`、`6h`、`12h`、`45s` 或整数毫秒），当 `CLOUDDIVE_IDLE_TIMEOUT_MS` 未设或为 `auto` 时自动换算并对齐 CNB `keepAliveTimeout` 与容器闲置关机时间；设 `CLOUDDIVE_IDLE_SHUTDOWN=0`（`false`/`off`）则关闭容器闲置自动关机。 |
| `CLOUDDIVE_START_URL` | *（空）* | 可选：Chrome 启动后自动打开的初始网址（仅允许 `http://` 或 `https://`，严格防注入，上限 2048 字符；在 `/status`、`/viewer/state` 与日志中脱敏为 `origin + pathname`，绝不暴露 query 敏感参数）。 |
| `CLOUDDIVE_VIEWER_UPLOAD_MAX_BYTES` | `104857600` | `POST /viewer/files/upload` 单文件大小上限（默认 100 MiB，可配）。 |
| `CLOUDDIVE_VIEWER_SESSION_TTL_MS` | `43200000` | 浏览器 `clouddive_viewer` `HttpOnly` 会话 Cookie 有效期毫秒数（默认 12 小时；`POST /viewer-ticket` 签发的 URL 分享票据仍保持 30 分钟短效安全边界）。运行期通过 `POST /viewer/session/refresh`（不重置 `idleMs`）及活跃 Viewer 请求自动滑动续期，已过期 Cookie 严格返回 `401` 绝不续命。 |

在 CNB 流水线中，若未配置其他供应商或本地网关，Viewer 对话会自动使用 `cnb`（`hy4-flash`，支持工具调用和截图）。
流水线自动鉴权，使用组织每月免费 AI Credits。可用 `CLOUDDIVE_CHAT_PROVIDER=cnb` 显式选择，或用 `CLOUDDIVE_CHAT_CNB_AUTO=0` 关闭自动回退。

### Chrome 托管策略

桌面会话在启动 Chrome 前更新 `/etc/opt/chrome/policies/managed/clouddive.json`。写入失败时会发出警告并沿用已有策略，镜像预置百度搜索并关闭翻译。可在 `chrome://policy` 查看当前 Chrome 版本支持的策略。

下载文件直接保存到工作区的 `downloads` 目录（默认 `/workspace/downloads`），无需选择位置。策略会阻止网站通知和定位，关闭密码保存、自动填充、浏览器登录、同步和拼写检查。启动器还会限制后台联网和组件更新。

### CNB 网页自定义按钮（Web Trigger）、4 分组临时调参与 `GET /` 口令解锁页

CloudDive 原生内置 **CNB 仓库页「执行 ▾」自定义按钮**、4 分组可折叠临时调参表单，以及零外链深色 **`GET /` 口令解锁页**（`POST /viewer/login` 采用 `timingSafeEqual` + 单 IP 纯内存防爆破限流 + `Path=/` `HttpOnly` Cookie，刷新 `/` 自动 `302` 直达 `/viewer/index.html`，且 Bearer-only 接口绝不接受 Viewer Cookie）：

- **公开主仓（`.cnb/web_trigger.yml` + `.cnb.yml`）**：
  - **「启动 CloudDive 云桌面（临时体验直开）」**（`onlyPreview: true`、监听 `8686`、仅公开体验流水线强制开启 `CLOUDDIVE_EPHEMERAL=1` + `CLOUDDIVE_DEMO_AUTO_CLAIM=1`，严禁在任何私有仓模板中开启）：`CLOUDDIVE_API_TOKEN` 留空时，启动阶段自动在内存中生成 32 位高熵随机强口令（绝不落盘、绝不进日志），首个打开预览页 `/` 的浏览器将经 `POST /viewer/demo-claim` 0 点击一次性自动解锁签发 `Path=/` `HttpOnly` Cookie 并立即上锁（`GET`/`HEAD` 健康探针绝不误消耗名额）；也可主动填入 ≥16 位自定义口令关闭自动认领、改走手动口令解锁，并按需调整 4 分组临时参数。
  - **「手动构建并发布 CloudDive 镜像」**：一键触发构建、容器自检并推送最新基础镜像。
- **私有运行仓（`template/.cnb/web_trigger.yml` + `template/.cnb.yml`）**：
  - 通过 `clouddive init --backend cnb --create-repo` 或 `profile init --create-repo` 新建私有 CNB 仓时，会自动在同一次提交中写入带 `imports: &clouddive_imports` 锚点的 `.cnb.yml`、`.cnb/web_trigger.yml` 与 `.cnb/api_trigger.yml`。
  - 提供 **「启动 CloudDive 云桌面（浏览器直开）」**（`8686` 仅预览）与 **「启动 CloudDive 云桌面（完整模式 · 含 CLI/Agent + WebIDE）」**（`18866` 完整模式）两个按钮，自动安全复用私有 Secret（表单绝不暴露口令输入框），完整支持 4 分组临时调参（含 `CLOUDDIVE_CHAT_PROVIDER="auto"` 与 `CLOUDDIVE_LIVE_PROVIDER="auto"` 自动探测）。
  - **已有私有 CNB 仓一键无损补齐**（先强校验目标仓 `visibility === "private"`，保留原有自定义 `cpus`/`image`/`imports`/`env` 与注释）：
    ```bash
    # 先预览变更（不提交不推送）
    clouddive [--project <服务>] [--profile <bot>] profile sync-triggers --dry-run
    # 一键无损补齐 `&clouddive_imports` 锚点、触发流水线与 `.cnb/{web,api}_trigger.yml`
    clouddive [--project <服务>] [--profile <bot>] profile sync-triggers
    ```

### 外部 CNB / Docker 仓库 1 行嵌入启动示例（临时模式）

无需绕开 `boot.sh` 或手写假存档脚本，直接通过镜像内置入口 `/usr/local/bin/clouddive-boot` 一行拉起完整带鉴权云桌面：

```bash
# 在外部 CNB 流水线或任意 Docker 容器中启动（CLOUDDIVE_API_TOKEN 至少 16 位强随机字符）：
CLOUDDIVE_EPHEMERAL=1 CLOUDDIVE_API_TOKEN="replace-with-random-token-16plus" \
  CLOUDDIVE_HIDE_DOCK=1 CLOUDDIVE_TZ="Asia/Shanghai" CLOUDDIVE_LANG="zh_CN.UTF-8" \
  CLOUDDIVE_IDLE_TIMEOUT_MS=0 clouddive-boot
```

### 3 层静默自动标注与 Viewer 可折叠工具抽屉

- **第 1 层（容器 / 服务端）**：启动时设置 `CLOUDDIVE_AUTO_OVERLAY=0`，或在运行中调用 `POST /viewer/preferences`（`{"autoOverlay": false}`）动态切换；显式 `POST /overlay` 与 `handoff` 警告条始终保留。
- **第 2 层（单次调用）**：CLI 支持 `clouddive browser ... --quiet` 与 `clouddive desktop ... --quiet`；MCP `clouddive_browser` / `clouddive_desktop` 支持可选布尔字段 `quiet: true`；HTTP `POST /browser` 与 `POST /desktop` 支持 `quiet: true`（及兼容别名 `no_overlay: true`）。
- **第 3 层（Viewer 浏览器侧）**：支持 URL 参数 `?overlay=0`（经过票据重定向自动保留）与 `localStorage` 记忆，或在抽屉「设置 / 状态」Tab 一键切换；关闭时隐藏普通自动标注/光标，始终保护 `handoff` 人工接管警告条不被误伤。
- **轻量 Web 工具抽屉**：默认完全收起，不影响极简桌面流与手机横屏体验；点击 HUD **工具** 或 **对话** 按钮（或点击分辨率胶囊）从右侧滑出毛玻璃面板（前端已零构建拆分为 `viewer-chat.mjs`、`viewer-drawer.mjs`、`viewer-overlay.mjs`、`viewer-audio.mjs` 与 `viewer-i18n.mjs`，严格登记于 `CLIENT_VIEWER_MODULES` 显式白名单，完整阻断键鼠/滚轮穿透到 X11，按 `Esc` 收起并恢复焦点），包含 **AI 对话**（`viewer-chat.mjs`）、**文件**（`GET /viewer/files`、`POST /viewer/files/upload`、`GET /viewer/files/download`、`POST /viewer/files/mkdir`、`POST /viewer/files/rename`、`DELETE /viewer/files`、`GET /viewer/files/preview`）、**剪贴板**（`GET/POST /viewer/clipboard` 及 Bearer `/clipboard`，支持 `xsel` 兜底、写入并粘贴 `Ctrl+V` 与接管模式 `Ctrl/Cmd+C` 一键拉取提示）、**终端**（`POST /viewer/exec`，复用 `env-policy.mjs` 脱敏环境与有界超时/输出）与 **设置**（基于 `Xtigervnc` + `xrandr` 的无重启热切分辨率预设与「适配窗口」、默认静音的交互式远程桌面音频开关——与窄屏 `<= 460px` 永不隐藏的顶栏 `#browserAudioBtn` 及底部 `#audioBtn` 实时同步，支持 `localStorage("clouddive_viewer_audio_pref")` 偏好记忆与首次手势自动解锁、服务端 `audioPlaying` 驱动的可关闭悬浮轻提示 `#audioPromptBar` 及语音副驾防啸叫联动、标注开关、镜像版本/短 SHA/构建时间、显示后端、降权安全模式与运行健康状态）五个 Tab。运行 `clouddive status` 时也会自动检测远端 `/health` 版本信息，镜像版本缺失或落后于本地 CLI 时给出清晰非阻塞升级提醒。

---
