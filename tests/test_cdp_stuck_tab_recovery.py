import asyncio
import base64
import hashlib
import json
import os
from pathlib import Path
import struct
import sys
import unittest

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "runtime"))

from automation.browser_engine import (  # noqa: E402
    BrowserEngine,
    _cdp_http_request,
    _is_cdp_connect_timeout_error,
    _is_loopback_host,
    _sanitize_cdp_target_url,
    recover_stuck_cdp_targets,
)

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"


def _ws_server_frame(payload: bytes, opcode: int = 0x1) -> bytes:
    header = bytearray([0x80 | (opcode & 0x0F)])
    n = len(payload)
    if n < 126:
        header.append(n)
    elif n < 65536:
        header.append(126)
        header.extend(struct.pack("!H", n))
    else:
        header.append(127)
        header.extend(struct.pack("!Q", n))
    return bytes(header) + payload


async def _read_client_ws_frame(reader: asyncio.StreamReader) -> tuple[int, bytes]:
    head = await reader.readexactly(2)
    opcode = head[0] & 0x0F
    masked = bool(head[1] & 0x80)
    length = head[1] & 0x7F
    if length == 126:
        length = struct.unpack("!H", await reader.readexactly(2))[0]
    elif length == 127:
        length = struct.unpack("!Q", await reader.readexactly(8))[0]
    mask = await reader.readexactly(4) if masked else b""
    data = await reader.readexactly(length) if length else b""
    if masked:
        data = bytes(b ^ mask[i & 3] for i, b in enumerate(data))
    return opcode, data


class _MockCdpServer:
    """In-process HTTP + RFC-6455 WebSocket mock of Chrome's 127.0.0.1:9222 CDP server."""

    def __init__(self, targets: dict[str, dict]):
        self.targets = targets
        self.stopped_ids: list[str] = []
        self.dismissed_dialog_ids: list[str] = []
        self.closed_ids: list[str] = []
        self.created_new_tabs: int = 0
        self._stop_event = asyncio.Event()
        self.server: asyncio.base_events.Server | None = None
        self.port: int = 0

    async def start(self):
        self.server = await asyncio.start_server(self._handle_conn, "127.0.0.1", 0)
        self.port = self.server.sockets[0].getsockname()[1]
        for tid, info in self.targets.items():
            info["id"] = tid
            info["webSocketDebuggerUrl"] = f"ws://127.0.0.1:{self.port}/devtools/page/{tid}"

    async def close(self):
        self._stop_event.set()
        if self.server:
            self.server.close()
            await self.server.wait_closed()

    async def _handle_conn(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        try:
            raw = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=3.0)
            lines = raw.decode("latin1").split("\r\n")
            req_line = lines[0].split(" ")
            method, path = req_line[0], req_line[1]
            headers = {}
            for ln in lines[1:]:
                if ":" in ln:
                    k, v = ln.split(":", 1)
                    headers[k.strip().lower()] = v.strip()

            if headers.get("upgrade", "").lower() == "websocket":
                key = headers["sec-websocket-key"]
                accept = base64.b64encode(hashlib.sha1((key + WS_GUID).encode("ascii")).digest()).decode("ascii")
                writer.write(
                    (
                        "HTTP/1.1 101 Switching Protocols\r\n"
                        "Upgrade: websocket\r\n"
                        "Connection: Upgrade\r\n"
                        f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
                    ).encode("ascii")
                )
                await writer.drain()
                tid = path.rsplit("/", 1)[-1]
                await self._handle_ws(tid, reader, writer)
                return

            if path == "/json/list":
                body = json.dumps(list(self.targets.values())).encode("utf-8")
                writer.write(
                    b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: "
                    + str(len(body)).encode("ascii")
                    + b"\r\n\r\n"
                    + body
                )
                await writer.drain()
                return

            if path.startswith("/json/close/"):
                tid = path.split("/json/close/", 1)[1]
                self.closed_ids.append(tid)
                self.targets.pop(tid, None)
                body = b"Target is closing"
                writer.write(
                    b"HTTP/1.1 200 OK\r\nContent-Length: "
                    + str(len(body)).encode("ascii")
                    + b"\r\n\r\n"
                    + body
                )
                await writer.drain()
                return

            if path.startswith("/json/new"):
                self.created_new_tabs += 1
                new_id = f"BLANK_{self.created_new_tabs}"
                new_t = {
                    "id": new_id,
                    "type": "page",
                    "title": "about:blank",
                    "url": "about:blank",
                    "webSocketDebuggerUrl": f"ws://127.0.0.1:{self.port}/devtools/page/{new_id}",
                    "_mode": "healthy",
                }
                self.targets[new_id] = new_t
                body = json.dumps(new_t).encode("utf-8")
                writer.write(
                    b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: "
                    + str(len(body)).encode("ascii")
                    + b"\r\n\r\n"
                    + body
                )
                await writer.drain()
                return

            writer.write(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n")
            await writer.drain()
        except Exception:
            pass
        finally:
            try:
                writer.close()
                await writer.wait_closed()
            except Exception:
                pass

    async def _handle_ws(self, tid: str, reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        while True:
            try:
                opcode, payload = await asyncio.wait_for(_read_client_ws_frame(reader), timeout=3.0)
            except Exception:
                break
            if opcode == 0x8:
                break
            if opcode != 0x1:
                continue
            msg = json.loads(payload.decode("utf-8"))
            cmd_id = msg.get("id")
            method = msg.get("method")
            target = self.targets.get(tid) or {}
            mode = target.get("_mode", "healthy")

            if method == "Page.stopLoading":
                self.stopped_ids.append(tid)
                if mode == "stuck_until_stop":
                    target["_mode"] = "healthy"
                reply = {"id": cmd_id, "result": {}}
                writer.write(_ws_server_frame(json.dumps(reply).encode("utf-8")))
                await writer.drain()
                continue

            if method == "Page.handleJavaScriptDialog":
                self.dismissed_dialog_ids.append(tid)
                reply = {"id": cmd_id, "result": {}}
                writer.write(_ws_server_frame(json.dumps(reply).encode("utf-8")))
                await writer.drain()
                continue

            if mode in ("stuck_until_stop", "permanently_wedged") and method in (
                "Page.createIsolatedWorld",
                "Runtime.evaluate",
            ):
                # Simulate hanging Chrome provisional/wedged renderer (never replies)
                try:
                    await asyncio.wait_for(self._stop_event.wait(), timeout=2.5)
                except asyncio.TimeoutError:
                    pass
                break

            if method == "Page.getFrameTree":
                reply = {"id": cmd_id, "result": {"frameTree": {"frame": {"id": tid}}}}
            elif method == "Page.createIsolatedWorld":
                reply = {"id": cmd_id, "result": {"executionContextId": 42}}
            elif method == "Runtime.evaluate":
                reply = {"id": cmd_id, "result": {"result": {"type": "number", "value": 1}}}
            else:
                reply = {"id": cmd_id, "result": {}}
            writer.write(_ws_server_frame(json.dumps(reply).encode("utf-8")))
            await writer.drain()


class TestCdpStuckTabRecovery(unittest.IsolatedAsyncioTestCase):
    def test_helpers_security_and_sanitization(self):
        self.assertTrue(_is_loopback_host("127.0.0.1"))
        self.assertTrue(_is_loopback_host("localhost"))
        self.assertTrue(_is_loopback_host("[::1]"))
        self.assertFalse(_is_loopback_host("example.com"))
        self.assertFalse(_is_loopback_host("169.254.169.254"))

        self.assertEqual(
            _sanitize_cdp_target_url("https://x.com/i/flow/login?token=secret123#frag"),
            "https://x.com/i/flow/login",
        )
        self.assertTrue(_is_cdp_connect_timeout_error(TimeoutError("boom")))
        self.assertTrue(_is_cdp_connect_timeout_error(RuntimeError("BrowserType.connect_over_cdp: Timeout 15000ms exceeded.")))
        self.assertFalse(_is_cdp_connect_timeout_error(RuntimeError("connect ECONNREFUSED 127.0.0.1:9222")))

    async def test_phase_a_stop_loading_unsticks_hung_tab_without_closing_user_tabs(self):
        mock = _MockCdpServer({
            "TAB_OK": {"type": "page", "title": "百度一下，你就知道", "url": "https://www.baidu.com/", "_mode": "healthy"},
            "TAB_X": {"type": "page", "title": "x.com", "url": "https://x.com/?secret=nope", "_mode": "stuck_until_stop"},
        })
        await mock.start()
        try:
            # Verify HTTP_PROXY does NOT break localhost CDP HTTP calls
            prev_proxy = os.environ.get("HTTP_PROXY")
            os.environ["HTTP_PROXY"] = "http://127.0.0.1:1"
            try:
                status, _ = await _cdp_http_request(f"http://127.0.0.1:{mock.port}", "/json/list")
                self.assertEqual(status, 200)
            finally:
                if prev_proxy is None:
                    os.environ.pop("HTTP_PROXY", None)
                else:
                    os.environ["HTTP_PROXY"] = prev_proxy

            engine = BrowserEngine(cdp_url=f"http://127.0.0.1:{mock.port}")
            attempts = 0

            async def fake_connect_once(timeout_ms: int):
                nonlocal attempts
                attempts += 1
                if mock.targets["TAB_X"]["_mode"] != "healthy":
                    raise RuntimeError("BrowserType.connect_over_cdp: Timeout 8000ms exceeded.")
                class FakeCtx:
                    pages = []
                class FakeBrowser:
                    contexts = [FakeCtx()]
                    def is_connected(self): return True
                engine._browser = FakeBrowser()

            engine._connect_over_cdp_once = fake_connect_once  # type: ignore[method-assign]
            await engine._ensure_connected()

            self.assertEqual(attempts, 2)
            self.assertEqual(mock.stopped_ids, ["TAB_X"])
            self.assertEqual(mock.closed_ids, [])
            self.assertIn("TAB_OK", mock.targets)
            self.assertIn("TAB_X", mock.targets)
            self.assertEqual(engine._last_cdp_recovery["stopped"][0]["url"], "https://x.com/")
        finally:
            await mock.close()

    async def test_phase_b_closes_only_permanently_wedged_tab_and_keeps_chrome_alive(self):
        # Case 1: One healthy tab + one permanently wedged tab -> closes ONLY wedged tab
        mock = _MockCdpServer({
            "TAB_OK": {"type": "page", "title": "12306", "url": "https://www.12306.cn/index/", "_mode": "healthy"},
            "TAB_DEAD": {"type": "page", "title": "x.com", "url": "https://x.com/", "_mode": "permanently_wedged"},
        })
        await mock.start()
        try:
            engine = BrowserEngine(cdp_url=f"http://127.0.0.1:{mock.port}")
            attempts = 0

            async def fake_connect_once(timeout_ms: int):
                nonlocal attempts
                attempts += 1
                if "TAB_DEAD" in mock.targets:
                    raise RuntimeError("BrowserType.connect_over_cdp: Timeout 8000ms exceeded.")
                class FakeCtx:
                    pages = []
                class FakeBrowser:
                    contexts = [FakeCtx()]
                    def is_connected(self): return True
                engine._browser = FakeBrowser()

            engine._connect_over_cdp_once = fake_connect_once  # type: ignore[method-assign]
            await engine._ensure_connected()

            self.assertEqual(attempts, 3)
            self.assertEqual(mock.stopped_ids, ["TAB_DEAD"])
            self.assertEqual(mock.closed_ids, ["TAB_DEAD"])
            self.assertEqual(mock.created_new_tabs, 0)
            self.assertIn("TAB_OK", mock.targets)
        finally:
            await mock.close()

        # Case 2: ALL tabs wedged -> opens about:blank BEFORE closing so Chrome does not exit
        mock2 = _MockCdpServer({
            "TAB_ONLY": {"type": "page", "title": "x.com", "url": "https://x.com/", "_mode": "permanently_wedged"},
        })
        await mock2.start()
        try:
            rec = await recover_stuck_cdp_targets(
                f"http://127.0.0.1:{mock2.port}",
                close_if_still_stuck=True,
                probe_timeout_s=0.4,
            )
            self.assertTrue(rec["acted"])
            self.assertEqual(mock2.created_new_tabs, 1)
            self.assertEqual(mock2.closed_ids, ["TAB_ONLY"])
            self.assertIn("BLANK_1", mock2.targets)
        finally:
            await mock2.close()

    async def test_non_timeout_error_does_not_trigger_recovery(self):
        engine = BrowserEngine(cdp_url="http://127.0.0.1:1")

        async def fake_connect_refused(timeout_ms: int):
            raise RuntimeError("connect ECONNREFUSED 127.0.0.1:9222")

        engine._connect_over_cdp_once = fake_connect_refused  # type: ignore[method-assign]
        with self.assertRaises(RuntimeError):
            await engine._ensure_connected()
        self.assertIsNone(engine._last_cdp_recovery)


if __name__ == "__main__":
    unittest.main()
