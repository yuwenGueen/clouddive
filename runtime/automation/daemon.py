#!/usr/bin/env python3
"""CloudDive Unix Domain Socket JSON-RPC 2.0 automation daemon.

Listens on a private UDS socket (default `/tmp/clouddive-run/automation.sock`, chmod 0600)
using newline-delimited JSON-RPC 2.0 frames. Completely replaces local TCP HTTP ports and
custom request-header protocols.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
from pathlib import Path
import re
import signal
import sys
import time
from typing import Any

# Support execution both as `python3 -m automation.daemon` and `python3 runtime/automation/daemon.py`
if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
    from automation import HandoffInterrupted
    from automation.browser_engine import BrowserEngine
    from automation.desktop_engine import DesktopEngine
else:
    from . import HandoffInterrupted
    from .browser_engine import BrowserEngine
    from .desktop_engine import DesktopEngine


MAX_LINE_BYTES = 16 * 1024 * 1024
MAX_CONTROL_LINE_BYTES = 64 * 1024
_MAX_SAFE_REVISION = 9_007_199_254_740_991
_ASCII_REVISION_RE = re.compile(r"^(?:0|[1-9][0-9]{0,15})$")


def _parse_required_revision(raw: Any) -> int | None:
    """Strictly validate a non-negative ASCII integer revision (`0` is valid; None/bool/empty/invalid rejected)."""
    if isinstance(raw, bool) or raw is None:
        return None
    if isinstance(raw, int):
        return raw if 0 <= raw <= _MAX_SAFE_REVISION else None
    if isinstance(raw, str):
        text = raw.strip()
        if _ASCII_REVISION_RE.fullmatch(text):
            val = int(text)
            return val if 0 <= val <= _MAX_SAFE_REVISION else None
    return None


class ReadOnlyControlClient:
    """Queries the Node gateway's read-only control UDS socket (fail-closed re-verification)."""

    def __init__(self, control_sock_path: str | Path | None):
        self.socket_path = str(control_sock_path) if control_sock_path else ""

    async def verify(self, expected_revision: Any = None) -> None:
        rev = _parse_required_revision(expected_revision)
        if rev is None:
            raise HandoffInterrupted("Control revision is required for execution re-verification.")
        if not self.socket_path or not os.path.exists(self.socket_path):
            raise HandoffInterrupted("Control verification socket is unavailable.")
        try:
            reader, writer = await asyncio.wait_for(
                asyncio.open_unix_connection(self.socket_path, limit=MAX_CONTROL_LINE_BYTES),
                timeout=1.0,
            )
        except (OSError, asyncio.TimeoutError, ValueError):
            raise HandoffInterrupted("Control verification socket connection failed.")
        try:
            writer.write(f"CHECK {rev}\n".encode("utf-8"))
            await writer.drain()
            raw = await asyncio.wait_for(reader.readline(), timeout=1.0)
            if not raw or len(raw) > MAX_CONTROL_LINE_BYTES or not raw.endswith(b"\n"):
                raise HandoffInterrupted("Control verification returned an invalid or oversized response.")
            try:
                state = json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                raise HandoffInterrupted("Control verification returned an invalid response.")
            if not isinstance(state, dict):
                raise HandoffInterrupted("Control verification returned an invalid response.")
            resp_rev = state.get("revision")
            rev_mismatch = isinstance(resp_rev, bool) or resp_rev != rev
            if state.get("allowed") is not True or state.get("userControl") is True or rev_mismatch:
                raise HandoffInterrupted(
                    state.get("error") or "Desktop is currently under human control.",
                    state=state,
                )
        except (OSError, asyncio.TimeoutError, asyncio.LimitOverrunError, ValueError):
            raise HandoffInterrupted("Control verification request failed, overflowed, or timed out.")
        finally:
            writer.close()
            try:
                await writer.wait_closed()
            except Exception:
                pass


class AutomationDaemon:
    """Line-delimited JSON-RPC 2.0 server over Unix Domain Socket."""

    def __init__(
        self,
        socket_path: str | Path,
        *,
        control_sock_path: str | Path | None = None,
        browser_engine: BrowserEngine | None = None,
        desktop_engine: DesktopEngine | None = None,
    ):
        self.socket_path = Path(socket_path)
        self.started_at = time.monotonic()
        self.browser = browser_engine or BrowserEngine(run_dir=self.socket_path.parent)
        self.desktop = desktop_engine or DesktopEngine(run_dir=self.socket_path.parent)
        self.control_client = ReadOnlyControlClient(control_sock_path)
        self._server: asyncio.AbstractServer | None = None
        self._stop_event = asyncio.Event()

    async def dispatch_rpc(self, request_obj: Any) -> dict[str, Any] | None:
        if not isinstance(request_obj, dict) or request_obj.get("jsonrpc") != "2.0" or "method" not in request_obj:
            return {
                "jsonrpc": "2.0",
                "id": request_obj.get("id") if isinstance(request_obj, dict) else None,
                "error": {"code": -32600, "message": "Invalid JSON-RPC 2.0 request."},
            }

        req_id = request_obj.get("id")
        method = str(request_obj.get("method") or "")
        params = request_obj.get("params") if isinstance(request_obj.get("params"), dict) else {}

        try:
            if method == "system.ping":
                result = {
                    "ok": True,
                    "pid": os.getpid(),
                    "uptimeMs": round((time.monotonic() - self.started_at) * 1000),
                    "chromeConnected": self.browser.connected,
                    "display": self.desktop.display,
                    "width": getattr(self.desktop, "width", 1920),
                    "height": getattr(self.desktop, "height", 1080),
                }
            elif method == "system.set_resolution":
                w = int(params.get("width") or 0)
                h = int(params.get("height") or 0)
                if not (640 <= w <= 3840 and 480 <= h <= 2160 and w % 2 == 0 and h % 2 == 0):
                    raise ValueError(f"Invalid desktop resolution {w}x{h}.")
                if hasattr(self.desktop, "set_resolution"):
                    self.desktop.set_resolution(w, h)
                if hasattr(self.browser, "resize_window_to_desktop"):
                    await self.browser.resize_window_to_desktop(w, h)
                elif hasattr(self.browser, "set_resolution"):
                    self.browser.set_resolution(w, h)
                result = {"ok": True, "width": w, "height": h}
            elif method == "system.shutdown":
                await self.browser.detach()
                self._stop_event.set()
                result = {"ok": True, "stopping": True}
            elif method == "browser.detach":
                result = await self.browser.detach()
            elif method == "control.sync":
                # Non-blocking immediate takeover revocation signal (never waits for browser._lock or delayed detach).
                if hasattr(self.browser, "notify_control_state"):
                    self.browser.notify_control_state(params.get("control"), params.get("revision"))
                result = {"ok": True}
            elif method == "browser.execute":
                args = params.get("args") if isinstance(params.get("args"), dict) else params
                rev = params.get("revision")
                action_name = str(args.get("action") or "").strip().lower() if isinstance(args, dict) else ""
                user_initiated = params.get("userInitiated") is True and action_name in (
                    "new_tab",
                    "open",
                    "back",
                    "forward",
                    "reload",
                    "switch_tab",
                    "close_tab",
                    "tabs",
                )
                ctrl_check = None if user_initiated else self.control_client.verify
                result = await self.browser.dispatch(args, control_check=ctrl_check, revision=rev)
            elif method == "desktop.execute":
                args = params.get("args") if isinstance(params.get("args"), dict) else params
                rev = params.get("revision")
                result = await self.desktop.dispatch(args, control_check=self.control_client.verify, revision=rev)
            elif method == "desktop.light_frame":
                lf_kwargs: dict[str, Any] = {"quality": int(params.get("quality") or 58)}
                if params.get("width"):
                    lf_kwargs["width"] = int(params["width"])
                if params.get("height"):
                    lf_kwargs["height"] = int(params["height"])
                result = await self.desktop.capture_light_frame(**lf_kwargs)
            else:
                if req_id is None:
                    return None
                return {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {"code": -32601, "message": f"Method not found: {method}"},
                }

            if req_id is None:
                return None
            return {"jsonrpc": "2.0", "id": req_id, "result": result}
        except HandoffInterrupted as hi:
            if req_id is None:
                return None
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "exitCode": HandoffInterrupted.exit_code,
                    "handoff": True,
                    "result": {"ok": False, "handoff": True, "error": str(hi)},
                },
            }
        except Exception as err:
            if req_id is None:
                return None
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32000, "message": str(err)[:500]},
            }

    async def _handle_client(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            while not reader.at_eof():
                try:
                    raw_line = await reader.readline()
                except (asyncio.LimitOverrunError, ValueError):
                    err = {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Frame too large."}}
                    writer.write((json.dumps(err) + "\n").encode("utf-8"))
                    await writer.drain()
                    break
                if not raw_line:
                    break
                line = raw_line.decode("utf-8", "replace").strip()
                if not line:
                    continue
                try:
                    req = json.loads(line)
                except json.JSONDecodeError as err:
                    resp = {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": f"Parse error: {err}"}}
                else:
                    resp = await self.dispatch_rpc(req)

                if resp is not None:
                    encoded = (json.dumps(resp, ensure_ascii=False, default=str) + "\n").encode("utf-8")
                    writer.write(encoded)
                    await writer.drain()
        except (ConnectionResetError, BrokenPipeError):
            pass
        finally:
            writer.close()
            try:
                await writer.wait_closed()
            except Exception:
                pass

    async def start(self) -> None:
        self.socket_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        try:
            os.chmod(self.socket_path.parent, 0o700)
        except OSError:
            pass
        if self.socket_path.exists():
            self.socket_path.unlink(missing_ok=True)

        self._server = await asyncio.start_unix_server(
            self._handle_client,
            path=str(self.socket_path),
            limit=MAX_LINE_BYTES,
        )
        try:
            os.chmod(self.socket_path, 0o600)
        except OSError:
            pass

    async def stop(self) -> None:
        self._stop_event.set()
        if self._server is not None:
            self._server.close()
            try:
                await self._server.wait_closed()
            except Exception:
                pass
            self._server = None
        await self.browser.detach()
        try:
            self.socket_path.unlink(missing_ok=True)
        except OSError:
            pass

    async def serve_forever(self) -> None:
        await self.start()
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGTERM, signal.SIGINT):
            try:
                loop.add_signal_handler(sig, self._stop_event.set)
            except NotImplementedError:
                pass
        try:
            await self._stop_event.wait()
        finally:
            await self.stop()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="CloudDive UDS JSON-RPC 2.0 automation daemon")
    default_run_dir = os.environ.get("CLOUDDIVE_RUN_DIR", "/tmp/clouddive-run")
    parser.add_argument(
        "--socket",
        default=os.environ.get("CLOUDDIVE_AUTOMATION_SOCK", str(Path(default_run_dir) / "automation.sock")),
        help="Unix Domain Socket path for automation JSON-RPC 2.0",
    )
    parser.add_argument(
        "--control-socket",
        default=os.environ.get("CLOUDDIVE_CONTROL_SOCK", str(Path(default_run_dir) / "control-ro.sock")),
        help="Read-only control query Unix Domain Socket exposed by gateway",
    )
    parser.add_argument("--cdp-url", default=os.environ.get("CLOUDDIVE_CDP_URL", "http://127.0.0.1:9222"))
    parser.add_argument("--display", default=os.environ.get("DISPLAY", ":99"))
    parser.add_argument("--width", type=int, default=1920)
    parser.add_argument("--height", type=int, default=1080)
    args = parser.parse_args(argv)

    run_dir = Path(args.socket).parent
    daemon = AutomationDaemon(
        args.socket,
        control_sock_path=args.control_socket,
        browser_engine=BrowserEngine(
            cdp_url=args.cdp_url,
            run_dir=run_dir,
            display=args.display,
            width=args.width,
            height=args.height,
        ),
        desktop_engine=DesktopEngine(
            display=args.display,
            width=args.width,
            height=args.height,
            run_dir=run_dir,
        ),
    )
    asyncio.run(daemon.serve_forever())
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
