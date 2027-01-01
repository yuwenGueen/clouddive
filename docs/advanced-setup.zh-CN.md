[返回首页](../README.zh-CN.md) · [English](advanced-setup.md)

## 为什么做 CloudDive？

平时让 AI Agent 帮你上网查资料、登录后台、跑脚本或操作桌面软件，经常会遇到几个头疼问题：

- **抢电脑**：本地浏览器自动化一来，鼠标焦点被抢、窗口乱跳，你根本没法同时干别的；
- **离不了本机**：合上电脑盖子或出门只带手机时，没法随时派活，也没法顺手帮 AI 扫个登录码；
- **常驻云主机太贵**：租一台 24 小时挂着的云桌面，绝大多数时间都在吃灰白花钱；
- **临时容器用完就忘**：普通沙箱一关机，网站登录态、自己装的工具和工作区文件全没了。

**CloudDive 的解法很简单**：同一份开源基础镜像同时兼容 **[CNB (`cnb.cool`)](https://cnb.cool) 国内免费工作区** 与 **[GitHub Codespaces](https://github.com/features/codespaces) 海外免费工作区**，通过 `--backend cnb`（默认）或 `--backend github` 一键切换，全部 `search` / `browser` / `desktop` / `overlay` / `handoff` / `viewer` / `live` 命令与 18 个 MCP 工具零差异复用。平时 **0 实例、0 常驻月租**；要用时约 **35~60 秒**按需拉起一台完整的 Linux 桌面（默认 `1920×1080`，支持 `--resolution` 配置），自动从你自己的私有 Release 解密恢复 Chrome 登录态、软件工具和文件；用完直接销毁，或放着不管 **闲置 30 分钟自动加密存档并销毁实例**。

---

## CNB 国内免费方案 vs GitHub Codespaces 海外免费方案

| 对比维度 | CNB 后端（`--backend cnb`，默认） | GitHub Codespaces 后端（`--backend github`） |
| :--- | :--- | :--- |
| **网络与访问区域** | 国内直连极速（适合访问国内网站、飞书、微信/企微生态） | 海外原生节点（可选 `SoutheastAsia` / `WestUs2` / `WestEurope` 等，适合访问海外站点与 API） |
| **免费额度参考** | CNB 免费个人云原生开发额度 | GitHub Free 每月 **120 核小时**（默认 2 核 `basicLinux32gb` 可用 **60 小时/月**）+ **15 GB** 免费存储 |
| **默认机器规格** | 既有仓沿用 `.cnb.yml` 中的 `cpus`（新建仓默认 4 核；`--cpus` 仅在值变化时无损局部修改 `runner.cpus`；注意 8c = 2×、16c = 4× 4 核核时消耗） | 2 核 `basicLinux32gb`（支持 `--machine` / `--cpus` / `--location`；`--machine` 优先，`--cpus` 动态查询 `/codespaces/machines` 并含静态回退；120 核小时/月 ≈ 2c 60h、4c 30h、8c 15h、16c 7.5h） |
| **公开基础镜像源** | `docker.cnb.cool/yuwen-gueen/clouddive:latest`（Fork 目录内自动推导为 `docker.cnb.cool/<slug>:latest`） | `ghcr.io/yuwengueen/clouddive:latest`（Fork 后自带 GitHub Actions 自动构建，Fork 目录内自动推导） |
| **加密状态存档** | 私有 CNB 仓库 Release（`state-store`） | 私有 GitHub 仓库 Release（`state-store`），同一 `CLDVGCM1` AES-256-GCM 加密格式 |
| **密钥注入方式** | 私有 CNB 密钥仓（`allow_slugs` 白名单） | 私有 GitHub 仓库 `Settings -> Secrets -> Codespaces` |
| **关机与防计费机制** | `clouddive down` 先存档再停机并删记录；闲置 30 分钟容器自驱停机 | `clouddive down` 先存档再 **`DELETE` 直接销毁**（避免停机残留吃满 15GB 免费存储）；闲置 30 分钟容器优先自销毁，无删权时降级停机 |
| **适合人群** | 国内主力日常使用、追求 35 秒极速冷启 | 海外网络访问需求、习惯 GitHub 生态或作为跨区域备用云桌面 |

---

## 核心亮点

- **不占本机、零常驻月租**：云端独立运行，本地电脑合盖或只用手机也能随时派活、随时接管；默认闲置 30 分钟由容器自动完成加密存档并关机销毁，无需本机挂定时任务。
- **20fps WebCodecs H.264 + 4:4:4 高清静止补帧**：内置低延迟视频流引擎，默认 **HD 高清档**（支持一键切换 **SD 省流量**），画面静止约 350ms 自动补发一帧 `yuvj444p` 4:4:4 无损色度清晰静止帧，小号中文字体依然锐利；浏览器不支持 WebCodecs 时自动无感降级 MJPEG 或 noVNC，断线与关机自动冻结最后一帧并弹出磨砂提示卡，绝不闪黑屏。
- **多厂商实时语音 + 视觉内置副驾驶（电脑 & iPhone 同一链接直开 🎙️）**：
  - 实时语音引擎已合并进容器主网关 `:18866`（`WSS /viewer/live`），无需额外起本地服务或暴露新端口；
  - 纯 WebSocket 零重依赖直连 **4+1 路主流实时模型**：**阿里云百炼 Qwen-Omni（国内直连）**、**智谱 GLM-Realtime（国内直连）**、**Google Gemini 4 Live**、**OpenAI Realtime** 及 **Custom 自定义兼容端点**；
  - 在私有密钥仓或 GitHub Codespaces Secrets 配置任意 1 个或多个 Key 后，电脑（Orca 标签页/独立窗）与 **iPhone Safari** 打开云桌面链接即可直接点 **🎙️ 语音** 开麦对话、看屏操作并随时下拉切换厂商；内置全链路防断连自愈（上游 `1000/1001/1005/1006/1011/1012/1013` 与 `go_away` 指数退避最多 5 次重连且稳定 `ready` 10s 自动清零计数、WS 控制帧 Ping + JSON `ping/pong` 双心跳与连续 2 周期失联容错防反代吞帧误杀、前端 `voiceWs` 自动退避重连与语音条一键 **重连** 按钮，遇到 `401` 会话过期立即停止循环并引导一键重新解锁）；未配置 Key 时按钮自动隐藏、零打扰；
  - 也完整保留可选本机模式 **`clouddive live`**，方便只愿把 API Key 留在本机 `127.0.0.1` 的用户。
- **Skydive 桌面动态标注浮层与拟人缓动光标**：通过实时 SSE 通道在视频画面上精准叠加 SVG/HTML 标注——高亮框（`box`）、箭头指引（`arrow`）、顶部步骤说明卡（`callout`）以及支持 **180–360ms 三次缓动滑行（`requestAnimationFrame` 微弧轨迹 + `prefers-reduced-motion` 自动降级）**、光标旁防溢出极简微标签与柔和淡蓝点击光晕波纹的 AI 虚拟光标。日常 `browser` 交互（`click`/`fill`/`type`/`hover`/`select`/`scroll` 及 `batch` 各步在未传 `--intent` 时）克制地仅呈现滑行光标 + 3~12 字微标签，告别顶部横幅与大红框遮挡网页，同时完整保留显式 `--intent`、`open`/`new_tab` 导航轻提示、显式 `POST /overlay` 与 `handoff` 警告条；并支持 3 层按需静默：容器环境变量 `CLOUDDIVE_AUTO_OVERLAY=0`、单次调用 `--quiet`（API `quiet`/`no_overlay`、MCP `quiet: true`）与 Viewer 端 `?overlay=0` / `localStorage` 开关（始终保留 `handoff` 人工接管警告条）。
- **Viewer 内置独立 AI 自然语言对话框 + 全工具多步 ReAct 引擎（`viewer-chat.mjs` + `chat-agent.mjs` + `chat-secrets.mjs`）**：点击顶部 HUD 的 **对话** 按钮（或侧栏第 1 个 Tab **AI 对话**，侧栏默认保持收起）即可直接用自然语言指挥云桌面，内置文字与步骤卡片交错流式排版（有序 `segments` 同时保留向后兼容的 `content`/`steps`）、**紧凑单行可折叠步骤徽章**与**对话底部实时计时运行胶囊**（脉冲圆点 + 实时步进摘要如 `批量操作浏览器 · 4/40 · 点击「美食」` + 实时秒表 `M:SS` + 一键停止，任务完成自动收起；严格零 `innerHTML` 防 XSS）、15s SSE 心跳保活、断流自动同步最新历史与手动停止区分、复用完整 `web_search` / `browser` / `exec` / `desktop` / `overlay` / `control` 工具集（单轮默认上限 40 次迭代，可通过 `CLOUDDIVE_CHAT_MAX_ITERATIONS` 配置 1–100，`AbortController` 随时中断，发新指令自动接管闲置人工控制权、执行中途遇点击/双按 `Esc` 立即 `409/125` 急停且绝不抢外部 `handoff` 等待）、可选附带当前 640p 桌面截图（`attachScreen`）及纯内存有界 40 条对话历史（绝不落盘 `/workspace` 或 Release）。支持 9 大 OpenAI 兼容供应商自动发现（`qwen`、`deepseek`、`ark`、`zhipu`、`openai`、`gemini`、`openrouter`、`cnb`、`custom`），兼容标准 `OPENAI_BASE_URL` / `OPENAI_API_BASE`（支持 userinfo 脱敏与本地 `127.0.0.1`/`localhost` 无鉴权 LiteLLM / One-API / Ollama 网关自动发现），三层优先级（`内存覆盖 > CLOUDDIVE_CHAT_* > 外部通用 LLM Key`），内置**带实时搜索的快捷模型下拉选择器**（点击当前模型胶囊调用 `GET /viewer/chat/models` 拉取上游 `/v1/models` 列表、内置 30s 缓存与一键刷新，失败平滑回退预设推荐，底部支持手动输入任意模型 ID 回车直切且完整保留既有 `baseUrl`/`apiKey`/`visionModel`），界面与接口永不回显明文（仅显示 `****1234` 脱敏尾号），并支持三档保存模式（`仅本次内存生效` / `独立私有 Secret 仓与文件`自动补齐 `.cnb.yml` `imports:` / `公共私有 Secret 文件`无损合并），写入任何 CNB Secret 仓前强校验 `visibility === "private"`（公开仓硬性 `403` 拒绝）。同步提供本机 CLI 命令 **`clouddive chat setup`**（支持 `--scope independent|shared|local` 与 `--apply-live` 经 Bearer `POST /chat/config` 免重启热推）、**`clouddive chat status`** 与 **`clouddive chat logs` / `chat history`**（经 Bearer `GET /chat/history` 一键排查时间线与工具步骤）。
- **Viewer 大屏并排分屏停靠模式（`left | right | overlay`）、无重启热切分辨率与按需远程音频回传**：点击顶部 HUD 的 **对话** 或 **工具** 按钮（默认收起）打开毛玻璃侧栏。视口宽度 `>= 1024px` 时默认启用 **并排分屏停靠（左屏右聊 `dock-right`，一键切换「停靠左侧 / 停靠右侧 / 浮层覆盖」并记忆到 `localStorage`，支持拖拽分隔条调宽，`< 1024px` 窄屏/手机自动回落浮层）**，云桌面 100% 自适应缩放绝不被遮挡，HUD 始终居中于画布上方，并由 `ResizeObserver` 实时同步指针与 Skydive 标注坐标零偏差。内置 **AI 对话**、**文件**（严格限制在 `/workspace` 根目录内防穿越/防符号链接逃逸、一键下载、拖拽/选择上传默认限 100 MiB、新建文件夹、安全重命名、弹窗二次确认删除及安全只读文本/光栅图片预览，SVG/HTML 一律按纯文本返回源码防 XSS）、**剪贴板**（云端 ↔ 本机双向 UTF-8 剪贴板同步 `GET/POST /viewer/clipboard` 及 Bearer `/clipboard`，支持写入并触发 `Ctrl+V` 与接管模式 `Ctrl/Cmd+C` 一键拉取提示）、**终端**（复用 `shell-runner.mjs` 与 `env-policy.mjs` 脱敏环境的受限 `/viewer/exec`）与 **设置 / 状态**（基于 `Xtigervnc` + `xrandr` 的无重启热切分辨率预设 `1280×800` / `1440×900` / `1600×900` / `1920×1080` / `1920×1200` / `2560×1440` 与「适配窗口」一键切换，不支持时自动退回 `Xvfb + x11vnc` 只读提示；基于 PulseAudio `clouddive_sink` → `WSS /viewer/audio` → Web Audio API `viewer-audio.mjs` 的按需桌面声音回传开关，默认静音、零收听零采集开销，窄屏 `<= 460px` 下顶栏 `#browserAudioBtn` 始终可见可点、与抽屉设置开关实时同步，支持 `localStorage("clouddive_viewer_audio_pref")` 偏好记忆与首次手势自动解锁、服务端 `audioPlaying` 探测驱动的可关闭悬浮轻提示 `#audioPromptBar`，并在开启实时语音副驾时自动静音防回声啸叫；本浏览器/服务端自动标注开关；空闲自动交还控制权开关（默认 60s，经 `POST /viewer/preferences` 热切换）；及镜像版本/短 SHA/构建时间、显示后端、安全模式、音频就绪、持久/临时模式、Dock、时区、语言、脱敏代理与健康状态）。全部 `/viewer/*` HTTP 与 WebSocket 接口均受 `viewerAuthorized` 保护且绝不暴露 `CLOUDDIVE_API_TOKEN`。
- **原生临时 / 嵌入式镜像模式（`CLOUDDIVE_EPHEMERAL=1`）、可选非 root 降权加固与桌面环境参数化**：外部 CNB / Docker 仓库可直接 1 行嵌入启动官方镜像（`CLOUDDIVE_EPHEMERAL=1 CLOUDDIVE_API_TOKEN=... clouddive-boot`），无需手写假存档脚本、无需 `CLOUDDIVE_ARCHIVE_KEY` 或平台 Token，自动跳过远端恢复与上传同时保留网关鉴权；可选开启 `CLOUDDIVE_DROP_PRIVILEGES=1` 后，所有桌面进程（X Server、D-Bus、PulseAudio、Openbox/tint2/fcitx5、Chrome、websockify、automation daemon）及 `/exec`、`/viewer/exec`、`xclip`、`xdotool`、`xrandr`、`ffmpeg` 子进程均经 `setpriv --no-new-privs` 降权至 uid `1000` 普通用户 `clouddive` 运行（默认 `0`，确保 CNB、Codespaces 与 DinD 外部嵌入零回归）；同时原生支持显示后端（`CLOUDDIVE_DISPLAY_BACKEND=auto|xtigervnc|xvfb`）、远程音频（`CLOUDDIVE_AUDIO=1|0`）、`CLOUDDIVE_HIDE_DOCK=1`、`TZ`/`CLOUDDIVE_TZ`、`CLOUDDIVE_LANG` 及 `CLOUDDIVE_PROXY`（强制脱敏）。
- **零摩擦接管、两层智能自动接管与一键 `clouddive handoff` 极速登录交接**：
  - 需要你扫码登录、输密码或过验证码时，Agent 只需**一次调用** `clouddive handoff`（或 MCP `clouddive_handoff`），自动完成开机、打开目标网页、弹出指引提示、打开或复用画面、移交控制权并进入等待；
  - 你随时可以在画面上**直接点击/输入**或**连按两下 `Esc`** 毫秒级抢回控制权（立即中断 AI 操作并返回 `HTTP 409`）；
  - 随手点画面接管后即使忘了点 **`Return to Agent`**，在 Viewer 内发新对话/新语音轮次会自动接管一次并弹轻提示，空闲无键鼠操作 60s（`CLOUDDIVE_AUTO_RETURN_MS`，抽屉「设置」可一键开关）也会自动交还给 AI——同时**执行途中点画面/双按 `Esc` 仍毫秒级 `409/125` 急停**，且**外部 `clouddive handoff` 等待期间（`waitingCount > 0`）绝不误抢权**；
  - 显式登录交接完成后点击画面底部醒目的脉冲按钮 **`✓ Done · Return to Agent`**（或按 `Alt+Shift+R`），毫秒级唤醒等待中的 Bot 自动继续往下执行，不用再回聊天框打字催促。
- **完整可持久化 Linux 桌面**：基于 Debian 12 Bookworm 打造的轻量完整桌面壳——`openbox` 窗口管理器（正常可切换的最大化 Chrome + 右键应用菜单）、深色 `tint2` 任务栏、`xfce4-terminal` 终端、`pcmanfm` 文件管理器、`mousepad` 编辑器、`fcitx5` 中文拼音输入法（`Ctrl+Space` 切换）；通过流式 `AES-256-GCM (CLDVGCM1) + zstd` 加密存档与 **Chromium 白名单清单模型（Allowlist Manifest）** 持久化：
  - Chrome 关键登录态与持久化数据（`Local State`、`Cookies` / `Network/Cookies`、`Login Data`、`Web Data`、`Preferences` / `Secure Preferences`、`Bookmarks`、`Local Storage`、`Session Storage`、限额 `IndexedDB`、会话与扩展存储，天然跳过庞大缓存目录，归档更小更快）；
  - `/workspace` 工作区文件；
  - `/workspace/.clouddive/local/bin` 用户自装便携工具（自动加入 `PATH`）；
  - `/workspace/.clouddive/config` 桌面软件配置；
  - `/workspace/.clouddive/packages.txt` 声明式软件包（用 `clouddive install apt:... pip:... npm:...` 安装后，下次重建容器开机后台自动补装，重启不丢软件）。
- **手机端开箱即用**：手机浏览器打开实时画面自动适配刘海与底部安全区（四边零裁切），顶部控制栏默认折叠成右上角极简胶囊；支持**一键 90° 横屏铺满**（竖屏画面面积放大 2.5 倍以上，触控点击与滑动滚动方向精确对齐），在 iOS Safari / 微信 / WebView 中自动隐藏无效全屏按钮，切横屏或切换画质后自动收起菜单；自带底部快捷按键栏（`Esc / Enter / ⌫ / Tab / 粘贴或输中文 / 🎙️ 语音 / 2x 缩放平移 / 横屏 / PgUp / PgDn`），手机登录网站、输中文验证码、语音指挥同样顺手。
- **零依赖单文件 CLI + 18 工具 MCP + 通用 Skill + 可选 Orca 插件**：
  - 本地 CLI 仅依赖 Python 3 标准库，单文件直接运行，同时内置标准 JSON-RPC 2.0 `stdio` MCP Server（共 18 个 `clouddive_*` 工具，含 `clouddive_web_search`）与通用 [`skills/clouddive/SKILL.md`](../skills/clouddive/SKILL.md)；
  - 提供独立弹窗（`--window`）、Orca 内嵌分屏页（`--orca-tab`）、无边框嵌入协议（`?embed=1`）以及可选的 Orca 右侧栏插件（`plugins/orca-clouddive/`）。
  - > **说明**：实时语音模型与 Orca 插件均**完全可选**。不配置任何模型 API Key、不安装插件时，CloudDive 的全部核心云桌面、高清流、标注、接管与持久化能力均 100% 独立可用。

---

## 整体架构与公私仓安全隔离

```mermaid
flowchart LR
    subgraph Local["本机 / 手机浏览器 / AI Agent 客户端"]
        CLI["clouddive CLI 与 stdio MCP（18 个工具）"]
        CFG["本机配置 ~/.config/clouddive（0600 权限）"]
        BROWSER["电脑 / iPhone Safari 同一 HTTPS 链接（画面 + 内置 🎙️ 语音）"]
        LIVE["可选：本机 clouddive live（127.0.0.1:18867，Key 仅留本机）"]
    end

    subgraph Public["公开开源仓（不含任何个人数据）"]
        IMG["公开基础镜像：CNB Docker / GHCR（ghcr.io/{owner}/clouddive:latest）"]
    end

    subgraph Private["你自己的私有仓库（CNB 私有仓 或 GitHub 私有仓）"]
        SEC["私有密钥（CNB 密钥仓 allow_slugs 或 GitHub Codespaces Secrets）"]
        GW["单端口鉴权网关 :18866（内存控制状态机 + Node X11 输入桥接 + WSS 视频流 + SSE 标注 + WSS /viewer/live）"]
        DESK["X11 :99 完整 Linux 桌面，默认 1920×1080（UDS JSON-RPC 2.0 自动化守护 + Openbox + tint2 + fcitx5 + Chrome）"]
        REL["私有 Release: state-store（CNB / GitHub Releases，CLDVGCM1 AES-256-GCM + zstd 加密存档）"]
    end

    CFG -. "读取配置与 Token" .-> CLI
    CLI -- "HTTPS Bearer :18866" --> GW
    BROWSER -- "HTTPS + WSS（画面 + 内置语音）" --> GW
    LIVE -. "本机转发工具调用" .-> GW
    IMG -- "拉取纯净基础环境" --> GW
    SEC -- "注入网关 Token / 存档密钥 / 可选实时语音 Key" --> GW
    GW -- "严格剥离全部密钥后派生子进程" --> DESK
    DESK <-- "开机解密恢复 / 关机或闲置加密上传" --> REL
```

### 公私仓严格隔离原则

> **重要安全提示**：公开仓只放开源代码与纯净空镜像；你的个人 Cookie、网站登录态、工作区文件和密钥**必须保存在你自己的私有仓库（私有 CNB 仓库/密钥仓 或 私有 GitHub 仓库/Codespaces Secrets）中**，切勿将任何私密存档或密钥写入公开仓库！

| 组件 | 存放位置 | 包含内容 | 安全边界 |
| :--- | :--- | :--- | :--- |
| **公开代码与基础镜像** | 公开仓库（CNB / GitHub + GHCR） | 源码、`Dockerfile`、`.github/workflows/build-image.yml`、桌面默认配置、CLI/MCP、测试与文档 | 零密钥、零个人存档、零隐私痕迹；任意 Fork 均可自动构建自己的 GHCR 镜像 |
| **个人运行仓** | **你自己的私有 CNB 或 GitHub 仓库**（如 `<组织或用户名>/my-clouddive`） | CNB 放 `.cnb.yml`；GitHub 放 `.devcontainer/devcontainer.json`，及私有 `state-store` Release | 仅本人/授权成员可访问；最多保留最近 3 份加密快照 |
| **加密存档文件** | 私有运行仓的 `state-store` Release | Chromium 白名单持久化数据、`/workspace`、`.clouddive/local`、`.clouddive/config`、`packages.txt` | 流式 `CLDVGCM1` 加密（PBKDF2-SHA256 20 万次迭代 + AES-256-GCM），恢复异常时自动写 `restore-failed` 保护远端旧档不被覆盖 |
| **访问凭证与实时模型密钥** | **CNB 私有密钥仓 / GitHub Codespaces Secrets** + 本机 `0600` 文件 | `CLOUDDIVE_API_TOKEN`、`CLOUDDIVE_ARCHIVE_KEY`、`CNB_TOKEN` / `GITHUB_TOKEN` / `GH_TOKEN` / `CLOUDDIVE_GH_TOKEN`，以及可选的 8 类大模型 API Key | 统一策略模块 `env-policy.mjs` 在向 `/exec`、Chrome、桌面应用、UDS 自动化守护进程与 `packages.py` 派发子进程前强制剥离全部 CNB/GitHub/Codespaces 凭据、CNB/IDE 注入凭证（`ACC_PRODUCT_CONFIG*`、`CODEBUDDY_TOKEN`）及 8 类模型 Key；`/viewer/live/providers` 仅返回厂商元数据，绝不返回任何 Key 明文或前缀 |

---

## 3 分钟快速上手

> **零基础 3 步交互向导**：装好本机 CLI 后，直接在终端运行 **`clouddive init`** 即可进入 3 步新手向导——第 1 步选平台（`1=cnb` 国内免费 / `2=github` 海外 Codespaces 免费 60h/月），第 2 步直给创建 Token 链接或自动探测 `gh` 并做轻量只读验活（含检查 GitHub `X-OAuth-Scopes`），第 3 步自动生成强随机密钥。配置完成后随时可运行 **`clouddive doctor`**（或 `clouddive doctor --json`）一键只读体检。

### 方案 A：CNB 国内免费后端（默认 `--backend cnb`）

> 默认由 `clouddive init` 创建运行仓与私有密钥仓，按提示输入 Token 即可。以下是手动配置方法，使用前执行 `export CLOUDDIVE_CNB_AUTO_SYNC=0`，完成后执行 `unset CLOUDDIVE_CNB_AUTO_SYNC`。

#### 第 1 步：创建你自己的私有 CNB 运行仓、私有密钥仓与 `CNB_TOKEN`

1. 在 [CNB (`cnb.cool`)](https://cnb.cool) 新建一个**私有仓库**作为你的个人云桌面运行仓，例如 `<你的组织>/my-clouddive`。
2. 复制本仓库的 [`template/.cnb.yml`](../template/.cnb.yml) 到你的私有仓库根目录 `.cnb.yml`，将其中 `imports:` 的地址改成你自己的私有密钥文件地址。
3. 在你自己的私有密钥仓库（如 `<你的组织>/secrets`）中，参考 [`template/secrets.example.yml`](../template/secrets.example.yml) 新建 `clouddive.yml`，并将 `allow_slugs` 改成 `["<你的组织>/my-clouddive"]`（如需手机/电脑直接开麦语音副驾驶，可在此文件按注释补充任意 1 个或多个实时模型 Key）。
4. 打开 CNB Token 创建直达页 [`https://cnb.cool/profile/token`](https://cnb.cool/profile/token) 生成 `CNB_TOKEN`（已对照 `api.cnb.cool/swagger.json` 核实；CNB Token 页面暂不支持 URL 参数预勾选）：
   - **最小必勾权限**：`repo-basic-info:r`（读仓库与私有性校验）、`repo-code:rw`（读写 `.cnb.yml`）、`repo-release:rw`（加密存档 Release 读写）、`repo-cnb-trigger:rw`（启停云桌面与查构建状态/日志）、`repo-cnb-detail:r`（获取访问地址）、`repo-cnb-history:r`（查构建历史）、`account-engage:rw`（列出/停删云桌面与探测顶层组织）
   - **自动建私有仓必勾（`--create-repo` / `--auto-create` 需要）**：额外勾选 `group-resource:rw`
   - **可选**：`account-profile:r`（仅旧接口回退 `GET /user` 时需要；`GET /user/token/introspect` 为零 scope）
   - **使用范围**：选择**「全部资源」**或**「指定目标组织（Group）」**（勿选 `none` 仅公开资源或单个仓库）
   - CNB 组织名 = `https://cnb.cool/<这里>/clouddive` 的第一段（不是用户名/昵称）。

#### 第 2 步：安装本机 CLI、初始化 CNB 配置并运行 `doctor` 体检

CloudDive CLI 是单文件 Python 3 脚本，**零第三方依赖**，macOS / Linux 开箱即用：

```bash
# 从 CNB 克隆（国内推荐），或从 GitHub 克隆
git clone https://cnb.cool/yuwen-gueen/clouddive.git
# git clone https://github.com/yuwenGueen/clouddive.git

mkdir -p ~/.local/bin
ln -sf "$(pwd)/clouddive/cli/clouddive" ~/.local/bin/clouddive

# 确保 ~/.local/bin 在 PATH 中，检查版本
clouddive --version

# 初始化 ~/.config/clouddive/{config.env, secrets.env (0600)}
# 方式 1（推荐）：自动创建独立私有运行仓 + 推送 .cnb.yml + 生成密钥（需 CNB Token 勾选 group-resource:rw）
clouddive init --backend cnb --owner <你的组织> --create-repo --auto-create --generate-keys
# 方式 2：绑定已有私有仓
# clouddive init --backend cnb --repo <你的组织>/my-clouddive --generate-keys
# 方式 3：直接运行交互式 3 步新手向导（仓库留空直接回车即可引导自动建私有仓）：
# clouddive init

# 一键只读体检（校验配置、CNB /user/token/introspect 权限与资源范围及 /user 回退、secrets.env 0600 权限与本机依赖，绝不打印密钥）
clouddive doctor
```

将终端输出的 `CLOUDDIVE_API_TOKEN` 和 `CLOUDDIVE_ARCHIVE_KEY` 填入第 1 步的私有密钥文件 `clouddive.yml` 即可完成绑定。

---

### 方案 B：GitHub Codespaces 海外免费后端（`--backend github`）

#### 第 1 步：准备 GitHub 授权，并选择自动建私有仓（推荐）或手动准备

> **一步省心方式（推荐）**：安装 CLI 并完成下方 `gh` 授权后，直接运行 `clouddive init --backend github --create-repo --auto-create --generate-keys`，CLI 会自动新建独立**私有** GitHub 仓（如 `<你的用户名>/clouddive-default` 或通过 `--bot <name>` 命名，重名自动规避）、写入带解析镜像的 `.devcontainer/devcontainer.json`，并通过 `gh` 自动同步 `CLOUDDIVE_API_TOKEN` 与 `CLOUDDIVE_ARCHIVE_KEY` 到 Codespaces Secrets，可跳过下方手动步骤 1、2、4。

1. 在 GitHub 独立新建一个**私有仓库**，例如 `<你的用户名>/my-clouddive`（切勿直接复用公开 Fork 仓——**GitHub 公开 Fork 无法直接转私有**）。
2. 复制本仓库根目录的 [`.devcontainer/devcontainer.json`](../.devcontainer/devcontainer.json) 到你的私有仓库 `.devcontainer/devcontainer.json`（默认使用公开镜像 `ghcr.io/yuwengueen/clouddive:latest`；若你 Fork 了本仓库，`Build & Publish CloudDive Image (GHCR)` 会推送 `ghcr.io/<owner>/<repo>:latest`（改名亦匹配），在 Fork 目录内 CLI 会自动推导）。
3. 准备 GitHub 鉴权（必含 **`repo`** 与 **`codespace`** 两个权限）：
   - **推荐（已装 `gh` CLI）**：执行 `gh auth login -s codespace,repo`（已登录过则执行 `gh auth refresh -s codespace` 补权）；
   - **无 `gh` CLI（一键预勾权限 PAT 直达链接）**：打开 [`https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive`](https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive)，页面已自动预勾 `repo` 与 `codespace`，生成后复制即可。
4. 进入该私有仓库 **Settings → Secrets and variables → Codespaces**，添加以下 Repository Secrets：
   - `CLOUDDIVE_API_TOKEN`：网关访问 Bearer Token（由下方 `clouddive init` 生成）
   - `CLOUDDIVE_ARCHIVE_KEY`：加密存档主密钥（由下方 `clouddive init` 生成）
   - 可选 `CLOUDDIVE_GH_TOKEN`：若希望容器闲置 30 分钟时具备 `DELETE` 自销毁权限（默认内置 `GITHUB_TOKEN` 仅能读写当前仓 Release 与停机），可补充一个带 `codespace` + `repo` 权限的 PAT；
   - 可选实时语音 Key：`DASHSCOPE_API_KEY` / `ZHIPU_API_KEY` / `GEMINI_API_KEY` / `OPENAI_API_KEY` 等。

#### 第 2 步：安装本机 CLI、授权 `gh`、初始化 GitHub 后端并运行 `doctor` 体检

```bash
# 如尚未安装本机 CLI，可从 GitHub 或 CNB 克隆并建立软链
git clone https://github.com/yuwenGueen/clouddive.git
# 或：git clone https://cnb.cool/yuwen-gueen/clouddive.git
mkdir -p ~/.local/bin
ln -sf "$(pwd)/clouddive/cli/clouddive" ~/.local/bin/clouddive

# 1. 重要：为本机 GitHub CLI 授权 codespace + repo 权限（默认 gh 登录不含 codespace scope！）
gh auth login -s codespace,repo
# （若已登录过 gh，直接补权：gh auth refresh -s codespace）
# （若未装 gh，请打开预勾权限 PAT 直达链接：https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive）

# 2. 初始化 GitHub 后端配置
# 方式 1（推荐）：自动创建独立私有运行仓 + 写 .devcontainer + gh 自动同步 Codespaces Secrets
#   （默认 isolated 模式；可用 --bot <name> 命名私有仓，如 <user>/clouddive-<name>；省略 --auto-create 仅手动逐个建仓）
clouddive init --backend github --create-repo --auto-create --generate-keys
# 方式 2：绑定已有私有仓（切勿填入公开 Fork 仓，CLI 会以 SECURITY REFUSAL 拒绝）
# clouddive init --backend github --repo <你的用户名>/my-clouddive --generate-keys
# 如同时使用 CNB 与 GitHub，可用 CLOUDDIVE_CONFIG_DIR 区分配置目录，互不干扰：
# CLOUDDIVE_CONFIG_DIR=~/.config/clouddive-gh clouddive init --backend github --repo <你的用户名>/my-clouddive --generate-keys

# 3. 一键只读体检（自动校验配置、GitHub /user 验活 + X-OAuth-Scopes 是否含 codespace/repo、0600 权限与本机依赖）
clouddive doctor
```

若未使用 `gh`（或采用手动绑定已有仓），将生成的 `CLOUDDIVE_API_TOKEN` 和 `CLOUDDIVE_ARCHIVE_KEY` 填入第 1 步的 GitHub Codespaces Secrets（使用 `--create-repo` 且本机有 `gh` 时会自动同步），随后即可一键唤醒：

```bash
# 按需创建 2 核 basicLinux32gb Codespace（吃满免费 60 小时/月），支持 --machine 与 --location 覆盖
clouddive up --backend github
# 指定亚太节点、机型 SKU 或核数/分辨率示例（分辨率为启动期生效）：
# clouddive up --backend github --location SoutheastAsia --machine basicLinux32gb
# clouddive up --backend github --cpus 4 --resolution 1920x1080

# 用完立即存档并直接 DELETE 销毁 Codespace（释放存储，不占每月 15GB 免费上限）
clouddive down --backend github
```

> **GitHub Codespaces 防踩坑提示**：
> 1. **`gh` 权限范围**：若 `clouddive up --backend github` 或 `--create-repo` 返回 `HTTP 401/403`（或 `clouddive doctor` 提示缺少权限），请先运行 `gh auth refresh -s codespace`（或 `gh auth login -s codespace,repo`），或使用预勾权限 PAT 链接 [`https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive`](https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive)。
> 2. **GitHub Fork 必读**：① **GitHub 公开 Fork 无法直接转私有**，务必通过 `--create-repo` 或单独新建私有运行仓（将公开 Fork 传给 `--repo` 会触发 `SECURITY REFUSAL`）。② 首次 Fork 如要使用自建 GHCR 镜像（`ghcr.io/<owner>/<repo>:latest`），需到 Fork 仓库的 **Actions** 页启用 workflow 并手动/推送触发一次 **`Build & Publish CloudDive Image (GHCR)`**，并确认该 GHCR Package 可被新建私有运行仓拉取（设为公开或在 Package 设置中授权访问），或暂用 `--image ghcr.io/yuwengueen/clouddive:latest` / `CLOUDDIVE_IMAGE=ghcr.io/yuwengueen/clouddive:latest`。
> 3. **15GB 存储防爆**：GitHub Free 每月免费存储仅 15GB，停机但未删除的 Codespace 仍持续计入磁盘占用；CloudDive 的 `clouddive down` 会先将加密快照上传至私有 GitHub Release 再**直接 `DELETE` 销毁实例**（除非显式传入 `--keep-record`）。
> 4. **端口公开与安全鉴权**：`.devcontainer/devcontainer.json` 与 `boot.sh` / `clouddive up` 会将 `:18866` 端口设为 `public`，以便本机 CLI 与手机 Safari 直连；该端口全程受强随机 `CLOUDDIVE_API_TOKEN` Bearer 鉴权 + 30 分钟短效 HMAC URL 分享票据保护（打开或解锁后自动换发 12 小时滑动续期 `HttpOnly` 会话 Cookie，经 `POST /viewer/session/refresh` 保活），未经鉴权或已过期请求一律返回 `401`。

---

### 第 3 步（双后端完全通用）：开机、看画面、派活与持久化

```bash
# 1. 按需唤醒云端 Linux 桌面（约 35~60 秒就绪，自动解密恢复上次状态与软件）
clouddive up
# 可选规格/分辨率覆盖（按需传递，默认 1920x1080；运行中实例改配不强重启，需 down 后再 up 生效）：
# clouddive up --cpus 8 --resolution auto   # 预设：1280x800 / 1440x900 / 1600x900 / 1920x1080 / 1920x1200 / 2560x1440，或 640..3840 x 480..2160 偶数 WxH

# 2. 直接展开实时高清画面（无需复制外链；若私有密钥已配语音 Key，页面内自带 🎙️ 一键开麦）
clouddive viewer --window                  # 弹出无地址栏原生感独立小窗
clouddive viewer --orca-tab --split right  # 在 Orca 内嵌分屏标签页中直接打开

# 3. 打开网页或启动任意 Linux 桌面软件
clouddive browser open "https://example.com"
clouddive desktop launch "xfce4-terminal --working-directory=/workspace"
clouddive desktop launch "pcmanfm /workspace"

# 4. 需要人工登录/扫码/过验证码时：一条命令极速接管并等待自动续跑
clouddive handoff --url "https://example.com/login" --message "请完成登录后点击底部 Done 按钮" --open window --json

# 5. 安装常用软件并持久化（容器销毁重建后开机自动恢复）
clouddive install apt:htop pip:rich

# 6. 用完立即存档关机（或者直接不管，闲置 30 分钟自动存档销毁）
clouddive down
```

---

### 方案 C：单机 Docker 一键启动（自有 VPS / 本地 Linux / macOS，`--backend docker`）

在自己的 Docker 宿主机运行单人常驻桌面，`/workspace` 卷直接本地持久化，无需 CNB 或 GitHub 账号：

- **真正一行零配置启动**：镜像内置默认 `CMD ["/usr/local/bin/clouddive-entrypoint"]` 与 `HEALTHCHECK`。不传 `CLOUDDIVE_API_TOKEN` 时自动在 `/var/lib/clouddive`（`0700`/`0600` 仅 root 可读，严格隔离在 `/workspace` 之外，Chrome 与非 root `clouddive` 用户无法读取）生成并持久化 48 位随机口令，并在 `docker logs` 输出 30 分钟签名 Viewer 链接。
- **4 档机型自动适配（`micro` / `lite` / `standard` / `performance`）**：不传启动参数时，`clouddive-entrypoint` 自动读取容器 cgroup / 宿主机有效 CPU 与内存并按档位匹配最佳参数（**任意显式 `docker run -e` 参数永远 100% 优先生效，绝不覆盖用户配置**）：

  | 机型档位 | 有效资源条件 | Profile | 默认分辨率 | H.264 / MJPEG 帧率 | 默认 H.264 码率（HD） | Chrome 渲染进程上限 | 闲置休眠 |
  | --- | --- | --- | --- | --- | --- | --- | --- |
  | `micro` | `<= 2C` 或 `< 4096 MiB`（如 2C4G） | `lite` | `1280x800` | `20` / `10` | `1800k / 2400k` | `3` | `30m` |
  | `lite` | `<= 4C` 或 `< 8192 MiB`（如 4C8G） | `lite` | `1280x800` | `20` / `10` | `2400k / 3200k` | `4` | `30m` |
  | `standard` | `<= 8C` 且 `>= 8192 MiB`（如 8C16G） | `standard` | `1920x1080` | `30` / `12` | 标准动态码率 | 不限（`0`） | `30m` |
  | `performance` | `>= 16C` 且 `>= 16384 MiB` | `standard` | `1920x1080` | `60` / `12` | 标准高帧率码率 | 不限（`0`） | `30m` |

- **只读声明式配置文件挂载**：支持将 `KEY=VALUE` 配置文件只读挂到 `/etc/clouddive/config.env:ro`（或通过 `-e CLOUDDIVE_CONFIG_FILE=/path/to/config.env` 指定路径）。入口脚本按白名单逐行安全解析（仅允许 `CLOUDDIVE_*` 与 `TZ` / `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY`，严禁 `source`/`eval` 执行任意 shell 代码）。严格优先级：**显式 `-e` 环境变量 > 挂载配置文件 > 4 档机型自动适配默认值**。
- **Agent 执行边界与防风控硬策略（`CLOUDDIVE_AGENT_POLICY` / `CLOUDDIVE_HUMAN_PACING`）**：
  - `standard`（默认）：全功能开放，由工具描述与内置提示词立下防风控执行边界；
  - `visual-browser`（推荐防风控可视模式）：服务端硬拦截隐蔽旁路抓取（`POST /web-search` 与 `browser(action="fetch")` 返回 `403 AGENT_POLICY_BLOCKED`），并自动开启 `CLOUDDIVE_HUMAN_PACING`（操作前加入 80–260ms 温和拟人停顿与平滑光标反馈）；
  - `strict-gui`（最严纯键鼠模式）：进一步拦截 CDP DOM 写入类操作（如 `click`/`fill`/`type`/`evaluate`/`batch`），仅允许只读观察（`snapshot`/`read`/`url`/`title`/`tabs`/`screenshot`）与 `/desktop` 真实 X11 键鼠操作。
- **零停机 API Key 热轮换与重启防回滚**：随时更新 `CLOUDDIVE_API_TOKEN` 而不重启容器、不断开 Chrome 已打开网页；轮换瞬间递增 `tokenEpoch` 并主动断开所有旧 Viewer WebSocket / SSE 流，旧 Token、旧 `?ticket=` 与旧 `clouddive_viewer` Cookie 毫秒作废。若当初用 `-e CLOUDDIVE_API_TOKEN=<old>` 启动容器，后续 `docker restart` 时入口脚本比对 `token-meta.json` 中的 `rotatedFromEnvHash` 自动保留已轮换的新 Key 绝不回滚（仅当重建容器传入全新的 `-e CLOUDDIVE_API_TOKEN=<brand_new>` 时才采纳新值）。
  - 容器内一键轮换：`docker exec clouddive clouddive-rotate-token [--set <new>] [--show] [--url https://desk.example.com]`
  - 宿主机脚本轮换：`./docker/deploy.sh rotate-token [--set <new>] [--show]`（同步更新 `0600` `.env`）
  - 本机 CLI 远程轮换：`clouddive rotate-token [--set <new>] [--show] [--json]`（同步更新本机 `0600` `secrets.env` 并清缓存）
- **闲置桌面休眠与秒级唤醒**：默认 `CLOUDDIVE_DESKTOP_SLEEP_MS=30m`（设 `0` 关闭）。无活跃 Viewer 且闲置达阈值时自动停止 X11/Chrome 释放内存，同时保留网关进程（`/health` 保持 `200 ready: true` 不误杀容器）；收到 Viewer 访问、`/viewer-ticket`、`/browser`、`/desktop` 或 `clouddive up` 时单并发锁秒级唤醒。
- **Docker 全量启动参数速查表**：

  | 启动参数 | Docker 默认值 | 可选值与说明 |
  | --- | --- | --- |
  | `CLOUDDIVE_API_TOKEN` | 自动生成（持久化于 `0600` `/var/lib/clouddive`） | 至少 16 位且不含空白/控制字符；支持 `clouddive-rotate-token` / `POST /auth/rotate-token` 零停机热轮换 |
  | `CLOUDDIVE_CONFIG_FILE` | `/etc/clouddive/config.env`（存在时自动读取） | 只读挂载的 `KEY=VALUE` 配置文件路径（白名单安全解析；显式 `-e` 永远优先） |
  | `CLOUDDIVE_PROFILE` | 按 4 档机型自动推导 | `standard` \| `lite` \| `auto` |
  | `CLOUDDIVE_RESOLUTION` | 按档位自动（`micro`/`lite` 为 `1280x800`，`standard`/`performance` 为 `1920x1080`） | `default` \| `auto` \| 任意偶数 `WxH`（`640..3840` × `480..2160`） |
  | `CLOUDDIVE_FPS` | `auto` | `auto` \| `20` \| `30` \| `60`（启动即生效为默认帧率模式） |
  | `CLOUDDIVE_QUALITY` | `hd` | `sd` \| `hd` \| `ultra`（启动即生效为默认画质档位） |
  | `CLOUDDIVE_MAX_BITRATE_KBPS` | `0`（按机型/档位自动） | `0` 或 `400..50000` 整数（3–6 Mbps 轻量服务器推荐 `2000`） |
  | `CLOUDDIVE_CHROME_RENDERER_LIMIT` | 按档位自动（`micro`=3，`lite`=4，`standard`/`performance`=0） | `0`（不限）或 `1..16` 整数，传入 `clouddive-chrome` |
  | `CLOUDDIVE_AGENT_POLICY` | `standard` | `standard` \| `visual-browser`（防风控可视模式） \| `strict-gui`（纯键鼠模式） |
  | `CLOUDDIVE_HUMAN_PACING` | `auto`（`visual-browser`/`strict-gui` 自动开 `1`，`standard` 默认 `0`） | `auto` \| `0` \| `1` |
  | `CLOUDDIVE_PORT` | `18866` | 网关监听端口（`1..65535`）。**同机多实例务必配合 `--name <名称> --port <端口>` 与 `-p 127.0.0.1:<端口>:18866`，避免使用 `--network host` 导致端口冲突** |
  | `CLOUDDIVE_REGION` | `auto`（海外默认） | `auto` \| `global`（Google + EN + UTC） \| `cn`（百度 + ZH + Asia/Shanghai） |
  | `CLOUDDIVE_TZ`（兼容 `TZ`） | `UTC` | IANA 时区，如 `Asia/Shanghai`、`Asia/Tokyo`、`America/New_York`、`auto` |
  | `CLOUDDIVE_LANG` | `en_US.UTF-8` | `en`、`zh`、`zh-TW`、`ja`、`ko`、`fr`、`de`、`es`（内置 8 种 UTF-8 系统 Locale；罕见语言透传 Chrome `--lang` 且 glibc 安全回退 `C.UTF-8`） |
  | `CLOUDDIVE_SEARCH_ENGINE` | `auto`（跟随区域） | `auto` \| `google` \| `baidu` \| `bing` \| `duckduckgo` |
  | `CLOUDDIVE_VIEWER_LANG` | `auto`（跟随浏览器） | `auto` \| `zh` \| `en`（Viewer 外壳初始语言，不覆盖用户手动切换） |
  | `CLOUDDIVE_DESKTOP_SLEEP_MS` | `30m` | 闲置桌面休眠阈值（如 `30m`、`1800000`，`0` 关闭） |
  | `CLOUDDIVE_IDLE_TIMEOUT_MS` | `0` | 容器自驱关机闲置时间（单机 Docker 默认 `0` 关闭） |
  | `CLOUDDIVE_TRUST_PROXY` | `0` | `0` \| `1..5` \| `true` \| `loopback` \| `private`（Caddy/Nginx 反代后开启防伪造 XFF） |
  | `CLOUDDIVE_BASE_PATH` | *（空）* | 同域名子路径前缀（如 `/clouddive`，Cookie 自动收窄到 `Path=/clouddive`） |
  | `CLOUDDIVE_EMBED_ALLOWED_ORIGINS` | *（空）* | 逗号分隔的 `https://` iframe 允许嵌入来源 |
  | `CLOUDDIVE_START_URL` | *（空）* | 启动时 Chrome 默认打开的 `http://`/`https://` 页面（状态接口自动脱敏 query） |
  | `CLOUDDIVE_PROXY` | *（空）* | `http://`、`https://`、`socks5://`、`socks5h://`（强制脱敏凭据；SOCKS5 自动 DNS 隔离） |
  | `CLOUDDIVE_HIDE_DOCK` | `0` | `0` \| `1`（自动隐藏底部浮空 `tint2` 任务栏） |
  | `CLOUDDIVE_AUTO_OVERLAY` | `1` | `1` \| `0`（启用或静默自动 Skydive 光标/提示标注） |
  | `CLOUDDIVE_AUDIO` | `1` | `1`（按需 PulseAudio 远程音频，零观看零 CPU） \| `0` |
  | `CLOUDDIVE_DISPLAY_BACKEND` | `auto` | `auto`（优先 `xtigervnc` 支持无重启热切分辨率） \| `xtigervnc` \| `xvfb` |
  | `CLOUDDIVE_DROP_PRIVILEGES` | `0` | `0` \| `1`（经 `setpriv --no-new-privs` 降权到 uid `1000` `clouddive` 运行桌面与 `/exec`） |
- **公网安全与反代（独立子域名 / 同域名子路径）**：容器只绑 `127.0.0.1:18866`，外网统一走 Caddy（[`docker/Caddyfile.example`](../docker/Caddyfile.example)）或 Nginx（[`docker/nginx.conf.example`](../docker/nginx.conf.example)）套 HTTPS——既保护口令与 `SameSite=Lax; Secure` 会话 Cookie，又能解锁 WebCodecs H.264（比纯 HTTP MJPEG 省数倍带宽）。走反代时加 `-e CLOUDDIVE_TRUST_PROXY=1` 防 `X-Forwarded-For` 伪造绕过登录限流；若复用已有域名的子路径（如 `/clouddive/`），再加 `-e CLOUDDIVE_BASE_PATH=/clouddive`（Cookie 自动收窄到 `Path=/clouddive`，但同域共享浏览器同源策略，仍优先推荐独立子域名）。
- **出网排障**：宿主机若跑着 Clash/Mihomo TUN 导致容器 `bridge` 无法出网，检查 `docker0` 转发规则，或临时切 `--network host` 验证（注意：同机多实例时勿用 `--network host`，请改用不同 `--name` 与 `--port` 端口映射避免端口冲突）。

```bash
# 1. 极简一行启动（无参自动按 4 档机型适配；不用 git clone，不用先建 .env）
#    国内 CNB 镜像源（海外换 ghcr.io/yuwengueen/clouddive:latest）
docker run -d --name clouddive --init --shm-size=1g \
  -p 127.0.0.1:18866:18866 \
  -v clouddive-workspace:/workspace \
  -v clouddive-state:/var/lib/clouddive \
  docker.cnb.cool/yuwen-gueen/clouddive:latest

# 进阶示例：挂载只读配置文件 + 开启防风控可视模式 + 多实例隔离端口
docker run -d --name clouddive-safe --init --shm-size=1g \
  -p 127.0.0.1:18867:18866 \
  -v clouddive-safe-ws:/workspace \
  -v clouddive-safe-state:/var/lib/clouddive \
  -v "$(pwd)/my-config.env:/etc/clouddive/config.env:ro" \
  -e CLOUDDIVE_AGENT_POLICY=visual-browser \
  docker.cnb.cool/yuwen-gueen/clouddive:latest

# 获取 30 分钟 Viewer 链接，或零停机热轮换 API Token
docker logs clouddive
docker exec clouddive clouddive-viewer
docker exec clouddive clouddive-rotate-token --url https://desk.example.com

# 2. 或用 Docker Compose / 引导脚本托管（支持多实例与全参数配置）
docker compose up -d                            # 零配置直接起 Compose
./docker/deploy.sh up --mirror cnb --name desk2 --port 18867 --resolution 1280x800 --fps 20 --quality sd --policy visual-browser
./docker/deploy.sh status                       # 查看版本、机型档位、策略、休眠状态
./docker/deploy.sh viewer                       # 签发 30 分钟 Viewer 链接
./docker/deploy.sh rotate-token                 # 零停机热轮换口令并同步更新 0600 .env
./docker/deploy.sh update                       # 拉取最新镜像重建
./docker/deploy.sh down                         # 停容器（保留 /workspace 数据卷）

# 3. 接入本机 CLI 与 MCP（`clouddive mcp` 18 工具原生支持 docker 后端）
clouddive init --backend docker --docker-url https://desk.example.com --api-token "<Token>"
clouddive doctor
clouddive up && clouddive viewer --window       # 若桌面在休眠，自动秒唤醒
clouddive rotate-token                          # 远程热轮换口令并自动更新本机 0600 secrets.env
clouddive down                                  # 让桌面休眠释放内存（不杀容器；停容器在宿主机运行 deploy.sh down）
```

---
