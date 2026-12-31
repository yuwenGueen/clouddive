#!/usr/bin/env python3
"""Clean-room async X11 desktop automation engine for CloudDive.

Provides:
- Full-screen desktop screenshot capture (dynamic resolution, default 1920x1080) with optional 100px grid overlay
- Fast proportional lightweight JPEG frames (max 640px wide) for Live Voice Copilot
- Window listing (`wmctrl`), window focusing, and secret-scrubbed GUI app launching
- Mouse & keyboard control with pre-action human-handoff enforcement (409 / exit 125)
"""

from __future__ import annotations

import asyncio
import base64
import io
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import time
from typing import Any, Awaitable, Callable

try:
    from . import HandoffInterrupted
except ImportError:  # pragma: no cover
    from automation import HandoffInterrupted  # type: ignore

ControlCheckFn = Callable[[int | None], Awaitable[None]]

SENSITIVE_EXACT = {
    "CNB_TOKEN",
    "CLOUDDIVE_API_TOKEN",
    "CLOUDDIVE_ARCHIVE_KEY",
    "CLOUDDIVE_CNB_TOKEN",
    "CLOUDDIVE_GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "GITHUB_GRAPHQL_TOKEN",
    "GITHUB_API_TOKEN",
    "CODESPACE_TOKEN",
    "CODESPACES_TOKEN",
    "ACTIONS_RUNTIME_TOKEN",
    "GITHUB_ACTIONS_RUNTIME_TOKEN",
    "GIT_ASKPASS",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GEMINI_REALTIME_URL",
    "DASHSCOPE_API_KEY",
    "DASHSCOPE_REALTIME_URL",
    "ZHIPU_API_KEY",
    "GLM_REALTIME_URL",
    "OPENAI_API_KEY",
    "OPENAI_REALTIME_URL",
    "AZURE_OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "ARK_API_KEY",
    "VOLC_API_KEY",
    "VOLCENGINE_API_KEY",
    "DOUBAO_API_KEY",
    "DEEPSEEK_API_KEY",
    "MOONSHOT_API_KEY",
    "MINIMAX_API_KEY",
    "OPENROUTER_API_KEY",
    "XAI_API_KEY",
    "GROQ_API_KEY",
    "TAVILY_API_KEY",
    "VSCODE_GIT_ASKPASS_EXTRA_ARGS",
    "CODEBUDDY_TOKEN",
}
SENSITIVE_CRED_RE = re.compile(r"^(?:GITHUB|GH|CODESPACES?|ACC_PRODUCT_CONFIG).*?(?:TOKEN|SECRET|KEY|AUTH|CREDENTIAL|COOKIE)?$", re.I)

KEY_ALIASES = {
    "enter": "Return",
    "return": "Return",
    "backspace": "BackSpace",
    "tab": "Tab",
    "esc": "Escape",
    "escape": "Escape",
    "space": "space",
    "up": "Up",
    "arrowup": "Up",
    "down": "Down",
    "arrowdown": "Down",
    "left": "Left",
    "arrowleft": "Left",
    "right": "Right",
    "arrowright": "Right",
    "home": "Home",
    "end": "End",
    "pageup": "Page_Up",
    "page_up": "Page_Up",
    "pagedown": "Page_Down",
    "page_down": "Page_Down",
    "delete": "Delete",
    "del": "Delete",
    "ctrl": "ctrl",
    "control": "ctrl",
    "alt": "alt",
    "shift": "shift",
    "meta": "super",
    "cmd": "super",
    "super": "super",
}

SAFE_KEYSYM_RE = re.compile(r"^[A-Za-z0-9_]{1,40}$")
ASCII_TEXT_RE = re.compile(r"^[\x20-\x7e]+$")


def scrubbed_desktop_env(display: str, workspace: Path) -> dict[str, str]:
    env = {}
    for k, v in os.environ.items():
        if (
            k in SENSITIVE_EXACT
            or k.startswith(("CNB_TOKEN", "CLOUDDIVE_", "GITHUB_TOKEN", "GH_TOKEN", "CODESPACE_TOKEN", "CODESPACES_TOKEN"))
            or SENSITIVE_CRED_RE.match(k)
        ):
            continue
        env[k] = v
    local_bin = str(workspace / ".clouddive" / "local" / "bin")
    path_val = env.get("PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin")
    if local_bin not in path_val.split(":"):
        env["PATH"] = f"{local_bin}:{path_val}"
    env["DISPLAY"] = display
    env.setdefault("XDG_CONFIG_HOME", str(workspace / ".clouddive" / "config"))
    env.setdefault("GTK_IM_MODULE", "fcitx")
    env.setdefault("QT_IM_MODULE", "fcitx")
    env.setdefault("XMODIFIERS", "@im=fcitx")
    env.setdefault("SDL_IM_MODULE", "fcitx")
    return env


def normalize_chord(raw: str) -> str:
    text = str(raw or "").strip()
    if not text:
        raise ValueError("Key or hotkey cannot be empty.")
    parts = [p.strip() for p in text.split("+") if p.strip()]
    if not parts or len(parts) > 5:
        raise ValueError(f"Invalid key chord '{text}'.")
    out = []
    for tok in parts:
        low = tok.lower()
        if low in KEY_ALIASES:
            out.append(KEY_ALIASES[low])
        elif re.match(r"^f([1-9]|1[0-2])$", low):
            out.append(tok.upper())
        elif SAFE_KEYSYM_RE.match(tok):
            out.append(tok)
        else:
            raise ValueError(f"Unsupported key token '{tok}'.")
    return "+".join(out)


def draw_coordinate_grid(jpeg_bytes: bytes, step: int = 100, quality: int = 84) -> bytes:
    """Render a clean 100px coordinate overlay grid onto a captured desktop JPEG."""
    from PIL import Image, ImageDraw

    img = Image.open(io.BytesIO(jpeg_bytes)).convert("RGBA")
    w, h = img.size
    overlay = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)

    line_color = (56, 189, 248, 120)
    pill_bg = (9, 14, 26, 200)
    text_color = (250, 204, 21, 245)

    for x in range(step, w, step):
        draw.line([(x, 0), (x, h)], fill=line_color, width=1)
        label = str(x)
        pill_w = max(24, len(label) * 6 + 6)
        draw.rectangle([x + 2, 2, x + 2 + pill_w, 16], fill=pill_bg)
        draw.text((x + 4, 3), label, fill=text_color)

    for y in range(step, h, step):
        draw.line([(0, y), (w, y)], fill=line_color, width=1)
        label = str(y)
        pill_w = max(24, len(label) * 6 + 6)
        draw.rectangle([2, y + 2, 2 + pill_w, y + 16], fill=pill_bg)
        draw.text((4, y + 3), label, fill=text_color)

    merged = Image.alpha_composite(img, overlay).convert("RGB")
    buf = io.BytesIO()
    merged.save(buf, format="JPEG", quality=quality, subsampling=0)
    return buf.getvalue()


def parse_wmctrl_lines(raw_text: str, active_wid: int | None = None) -> list[dict[str, Any]]:
    windows = []
    for line in (raw_text or "").splitlines():
        parts = line.split(None, 8)
        if len(parts) < 9:
            continue
        wid_hex, desktop, pid_s, x_s, y_s, w_s, h_s, _host, title = parts
        try:
            wid_int = int(wid_hex, 16)
        except ValueError:
            wid_int = -1
        windows.append(
            {
                "id": wid_hex,
                "desktop": int(desktop) if desktop.lstrip("-").isdigit() else 0,
                "pid": int(pid_s) if pid_s.isdigit() else 0,
                "x": int(x_s) if x_s.lstrip("-").isdigit() else 0,
                "y": int(y_s) if y_s.lstrip("-").isdigit() else 0,
                "width": int(w_s) if w_s.isdigit() else 0,
                "height": int(h_s) if h_s.isdigit() else 0,
                "title": title.strip(),
                "active": active_wid is not None and wid_int == active_wid,
            }
        )
    return windows


class DesktopEngine:
    """Async X11 desktop controller covering screen capture, windows, launching, and input."""

    def __init__(
        self,
        display: str | None = None,
        width: int = 1920,
        height: int = 1080,
        run_dir: str | Path | None = None,
        workspace: str | Path | None = None,
    ):
        self.display = display or os.environ.get("DISPLAY", ":99")
        self.width = max(1, int(width))
        self.height = max(1, int(height))
        self.run_dir = Path(run_dir or os.environ.get("CLOUDDIVE_RUN_DIR", "/tmp/clouddive-run"))
        self.workspace = Path(workspace or os.environ.get("CLOUDDIVE_WORKSPACE", "/workspace"))
        self._lock = asyncio.Lock()

    def set_resolution(self, width: int, height: int) -> None:
        self.width = max(1, int(width))
        self.height = max(1, int(height))

    def _light_frame_size(self, max_width: int = 640) -> tuple[int, int]:
        lw = max(2, (min(int(max_width), self.width) // 2) * 2)
        lh = max(2, int(round((self.height / self.width) * lw / 2.0)) * 2)
        return lw, lh

    def _env(self) -> dict[str, str]:
        return scrubbed_desktop_env(self.display, self.workspace)

    async def _run_proc(self, argv: list[str], *, timeout: float = 10.0, stdin_bytes: bytes | None = None) -> tuple[int, bytes, bytes]:
        proc = await asyncio.create_subprocess_exec(
            *argv,
            env=self._env(),
            stdin=asyncio.subprocess.PIPE if stdin_bytes is not None else asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            stdout, stderr = await asyncio.wait_for(proc.communicate(stdin_bytes), timeout=timeout)
        except asyncio.TimeoutError:
            try:
                proc.kill()
            except Exception:
                pass
            await proc.wait()
            raise TimeoutError(f"Command {argv[0]} timed out after {timeout}s")
        return proc.returncode or 0, stdout, stderr

    async def capture_jpeg_bytes(
        self,
        *,
        target_width: int | None = None,
        target_height: int | None = None,
        quality: int = 82,
        grid: bool = False,
    ) -> bytes:
        qv = max(1, min(18, round((100 - max(10, min(100, quality))) / 6) + 1))
        cmd = [
            "ffmpeg",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "x11grab",
            "-video_size",
            f"{self.width}x{self.height}",
            "-draw_mouse",
            "1",
            "-i",
            self.display,
            "-vframes",
            "1",
        ]
        if target_width and target_height and (target_width != self.width or target_height != self.height):
            cmd.extend(["-vf", f"scale={int(target_width)}:{int(target_height)}"])
        cmd.extend(["-q:v", str(qv), "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1"])

        rc, out, err = await self._run_proc(cmd, timeout=8.0)
        if rc != 0 or len(out) < 100:
            # Fallback to ImageMagick `import` if ffmpeg capture fails.
            rc2, out2, err2 = await self._run_proc(
                ["import", "-window", "root", "-quality", str(quality), "jpeg:-"],
                timeout=8.0,
            )
            if rc2 != 0 or len(out2) < 100:
                raise RuntimeError(f"Desktop capture failed: {(err or err2).decode('utf-8', 'replace')[:300]}")
            out = out2

        if grid:
            out = draw_coordinate_grid(out, step=100, quality=max(75, min(95, quality)))
        return out

    async def capture_light_frame(
        self,
        width: int | None = None,
        height: int | None = None,
        quality: int = 58,
    ) -> dict[str, Any]:
        default_w, default_h = self._light_frame_size(640)
        tw = int(width) if width else default_w
        th = int(height) if height else default_h
        raw = await self.capture_jpeg_bytes(target_width=tw, target_height=th, quality=quality, grid=False)
        return {
            "ok": True,
            "width": tw,
            "height": th,
            "bytes": len(raw),
            "base64": base64.b64encode(raw).decode("ascii"),
        }

    def _clamp_xy(self, x: Any, y: Any) -> tuple[int, int]:
        nx = max(0, min(self.width - 1, int(round(float(x)))))
        ny = max(0, min(self.height - 1, int(round(float(y)))))
        return nx, ny

    async def _list_windows(self) -> list[dict[str, Any]]:
        rc_act, out_act, _ = await self._run_proc(["xdotool", "getactivewindow"], timeout=4.0)
        active_wid = None
        if rc_act == 0:
            txt = out_act.decode("utf-8", "replace").strip()
            if txt.isdigit():
                active_wid = int(txt)
        rc, out, _ = await self._run_proc(["wmctrl", "-lGp"], timeout=5.0)
        if rc != 0:
            return []
        return parse_wmctrl_lines(out.decode("utf-8", "replace"), active_wid=active_wid)

    async def _write_clipboard(self, text: str, *, timeout: float = 3.0) -> bool:
        data = text.encode("utf-8")
        env = self._env()
        search_path = env.get("PATH")
        candidates: list[list[str]] = []
        if shutil.which("xsel", path=search_path):
            candidates.append(["xsel", "--clipboard", "--input"])
        if shutil.which("xclip", path=search_path):
            candidates.append(["xclip", "-selection", "clipboard", "-in"])
        if not candidates:
            candidates.append(["xclip", "-selection", "clipboard", "-in"])

        for argv in candidates:
            try:
                proc = await asyncio.create_subprocess_exec(
                    *argv,
                    env=env,
                    stdin=asyncio.subprocess.PIPE,
                    stdout=asyncio.subprocess.DEVNULL,
                    stderr=asyncio.subprocess.DEVNULL,
                )
            except FileNotFoundError:
                continue
            try:
                await asyncio.wait_for(proc.communicate(data), timeout=timeout)
            except asyncio.TimeoutError:
                try:
                    proc.kill()
                except Exception:
                    pass
                await proc.wait()
                continue
            if (proc.returncode or 0) == 0:
                return True
        return False

    async def _type_text(self, text: str) -> None:
        if not text:
            return
        if ASCII_TEXT_RE.match(text) and len(text) <= 240:
            rc, _, err = await self._run_proc(["xdotool", "type", "--clearmodifiers", "--delay", "4", "--", text], timeout=10.0)
            if rc == 0:
                return
            raise RuntimeError(err.decode("utf-8", "replace")[:250])

        if await self._write_clipboard(text):
            await asyncio.sleep(0.05)
            _, cls_out, _ = await self._run_proc(["xdotool", "getactivewindow", "getwindowclassname"], timeout=3.0)
            cls_name = cls_out.decode("utf-8", "replace")
            chord = "ctrl+shift+v" if re.search(r"terminal|xterm|alacritty|kitty|konsole", cls_name, re.I) else "ctrl+v"
            rc_paste, _, err_paste = await self._run_proc(["xdotool", "key", "--clearmodifiers", chord], timeout=5.0)
            if rc_paste != 0:
                raise RuntimeError(err_paste.decode("utf-8", "replace")[:250])
            return
        await self._run_proc(["xdotool", "type", "--clearmodifiers", "--delay", "10", "--", text], timeout=10.0)

    async def dispatch(
        self,
        args: dict[str, Any],
        control_check: ControlCheckFn | None = None,
        revision: int | None = None,
    ) -> dict[str, Any]:
        if not isinstance(args, dict):
            return {"exitCode": 1, "result": {"ok": False, "error": "args must be a JSON object."}}

        action = str(args.get("action") or "screenshot").strip().lower()
        async with self._lock:
            try:
                if control_check is not None:
                    await control_check(revision)
                res = await self._execute(action, args, control_check, revision)
                return {"exitCode": 0, "result": res}
            except HandoffInterrupted as hi:
                return {
                    "exitCode": HandoffInterrupted.exit_code,
                    "handoff": True,
                    "result": {"ok": False, "handoff": True, "error": str(hi)},
                }
            except Exception as err:
                return {
                    "exitCode": 1,
                    "result": {"ok": False, "action": action, "error": str(err)[:500]},
                }

    async def _execute(
        self,
        action: str,
        args: dict[str, Any],
        control_check: ControlCheckFn | None,
        revision: int | None,
    ) -> dict[str, Any]:
        if action == "screenshot":
            settle = float(args.get("settle_seconds") or 0)
            if settle > 0:
                await asyncio.sleep(min(3.0, settle))
            if control_check is not None:
                await control_check(revision)
            is_light = bool(args.get("light"))
            default_tw, default_th = self._light_frame_size(640) if is_light else (self.width, self.height)
            tw = int(args.get("width") or default_tw)
            th = int(args.get("height") or default_th)
            quality = int(args.get("quality") or (58 if is_light else 82))
            grid = bool(args.get("grid"))
            jpg = await self.capture_jpeg_bytes(target_width=tw, target_height=th, quality=quality, grid=grid)
            self.run_dir.mkdir(parents=True, exist_ok=True)
            shot_path = (
                Path(args["path"])
                if args.get("path")
                else (self.run_dir / f"shot-desktop-{int(time.time() * 1000)}-{secrets.token_hex(3)}.jpg")
            )
            shot_path.parent.mkdir(parents=True, exist_ok=True)
            shot_path.write_bytes(jpg)
            out: dict[str, Any] = {
                "ok": True,
                "action": "screenshot",
                "screenshot": str(shot_path),
                "width": tw,
                "height": th,
                "resolution": f"{self.width}x{self.height}",
                "grid": grid,
                "bytes": len(jpg),
            }
            if args.get("inline_base64"):
                out["base64"] = base64.b64encode(jpg).decode("ascii")
            return out

        if action == "windows":
            wins = await self._list_windows()
            return {"ok": True, "action": "windows", "count": len(wins), "windows": wins}

        if action == "focus":
            target = str(args.get("window") or "").strip()
            if not target:
                raise ValueError("focus requires 'window' title substring or hex id.")
            wins = await self._list_windows()
            low = target.lower()
            matched = next(
                (w for w in wins if w["id"].lower() == low or low in w["title"].lower()),
                None,
            )
            if not matched:
                raise ValueError(f"No window matched '{target}'.")
            await self._run_proc(["wmctrl", "-ia", matched["id"]], timeout=5.0)
            await self._run_proc(["xdotool", "windowactivate", matched["id"]], timeout=5.0)
            return {"ok": True, "action": "focus", "window": matched}

        if action == "launch":
            command = str(args.get("command") or "").strip()
            if not command:
                raise ValueError("launch requires 'command'.")
            cwd = str(args.get("cwd") or self.workspace)
            proc = subprocess.Popen(
                ["/bin/bash", "-lc", command],
                cwd=cwd if os.path.isdir(cwd) else str(self.workspace),
                env=self._env(),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                start_new_session=True,
            )
            return {"ok": True, "action": "launch", "pid": proc.pid, "command": command}

        if action in ("click", "double_click", "right_click"):
            x, y = self._clamp_xy(args["x"], args["y"])
            btn_map = {"left": "1", "middle": "2", "right": "3"}
            btn = "3" if action == "right_click" else btn_map.get(str(args.get("button") or "left").lower(), "1")
            if action == "double_click":
                argv = ["xdotool", "mousemove", str(x), str(y), "click", "--repeat", "2", "--delay", "60", btn]
            else:
                argv = ["xdotool", "mousemove", str(x), str(y), "click", btn]
            rc, _, err = await self._run_proc(argv, timeout=8.0)
            if rc != 0:
                raise RuntimeError(err.decode("utf-8", "replace")[:250])
            return {"ok": True, "action": action, "x": x, "y": y}

        if action == "move":
            x, y = self._clamp_xy(args["x"], args["y"])
            rc, _, err = await self._run_proc(["xdotool", "mousemove", str(x), str(y)], timeout=8.0)
            if rc != 0:
                raise RuntimeError(err.decode("utf-8", "replace")[:250])
            return {"ok": True, "action": "move", "x": x, "y": y}

        if action == "drag":
            fx, fy = self._clamp_xy(args.get("from_x", args.get("fromX", args.get("x"))), args.get("from_y", args.get("fromY", args.get("y"))))
            tx, ty = self._clamp_xy(args.get("to_x", args.get("toX")), args.get("to_y", args.get("toY")))
            btn_map = {"left": "1", "middle": "2", "right": "3"}
            btn = btn_map.get(str(args.get("button") or "left").lower(), "1")
            argv = [
                "xdotool",
                "mousemove", str(fx), str(fy),
                "mousedown", btn,
                "mousemove", str(tx), str(ty),
                "mouseup", btn,
            ]
            rc, _, err = await self._run_proc(argv, timeout=10.0)
            if rc != 0:
                raise RuntimeError(err.decode("utf-8", "replace")[:250])
            return {"ok": True, "action": "drag", "from": {"x": fx, "y": fy}, "to": {"x": tx, "y": ty}}

        if action == "scroll":
            argv = ["xdotool"]
            pt = None
            if args.get("x") is not None and args.get("y") is not None:
                x, y = self._clamp_xy(args["x"], args["y"])
                pt = {"x": x, "y": y}
                argv.extend(["mousemove", str(x), str(y)])
            direction = str(args.get("direction") or "down").lower()
            ticks = max(1, min(25, int(args.get("amount") or 5)))
            dir_btn = {"up": "4", "down": "5", "left": "6", "right": "7"}.get(direction)
            if not dir_btn:
                raise ValueError(f"Unknown scroll direction '{direction}'.")
            argv.extend(["click", "--repeat", str(ticks), "--delay", "12", dir_btn])
            rc, _, err = await self._run_proc(argv, timeout=8.0)
            if rc != 0:
                raise RuntimeError(err.decode("utf-8", "replace")[:250])
            return {"ok": True, "action": "scroll", "direction": direction, "amount": ticks, **(pt or {})}

        if action in ("key", "hotkey"):
            chord = normalize_chord(args.get("keys") or args.get("key") or "")
            rc, _, err = await self._run_proc(["xdotool", "key", "--clearmodifiers", chord], timeout=8.0)
            if rc != 0:
                raise RuntimeError(err.decode("utf-8", "replace")[:250])
            return {"ok": True, "action": action, "keys": chord}

        if action == "type":
            raw_val = args.get("value")
            if raw_val is None:
                raw_val = args.get("content")
            if raw_val is None:
                raw_val = args.get("text")
            val = "" if raw_val is None else str(raw_val)
            if val:
                await self._type_text(val)
            if args.get("submit") is True:
                await self._run_proc(["xdotool", "key", "--clearmodifiers", "Return"], timeout=5.0)
            return {"ok": True, "action": "type", "length": len(val), "submitted": bool(args.get("submit"))}

        raise ValueError(f"Unknown desktop action '{action}'.")
