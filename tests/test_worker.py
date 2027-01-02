"""Unit tests for the embedded Python worker in src/worker-source.ts."""

from __future__ import annotations

import asyncio
import importlib.util
import re
import sys
import tempfile
import time
import types
import unittest
from unittest.mock import AsyncMock, patch
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
WORKER_SOURCE_TS = REPO_ROOT / "src" / "worker-source.ts"


def _load_worker_module() -> Any:
    """Extract WORKER_PY from src/worker-source.ts and load it with a mock zendriver.cdp."""
    ts = WORKER_SOURCE_TS.read_text("utf-8")
    m = re.search(r"export const WORKER_PY = String\.raw`([\s\S]*)`;", ts)
    if not m:
        raise AssertionError("Failed to extract WORKER_PY from src/worker-source.ts")
    py_source = m.group(1)

    # Provide lightweight stub for zendriver.cdp so tests run without Chrome or venv
    zd_mod = types.ModuleType("zendriver")
    cdp_mod = types.ModuleType("zendriver.cdp")
    input_mod = types.ModuleType("zendriver.cdp.input_")
    dom_mod = types.ModuleType("zendriver.cdp.dom")
    page_mod = types.ModuleType("zendriver.cdp.page")

    class MouseButton(str):
        pass

    class BackendNodeId(int):
        def to_json(self) -> int:
            return int(self)

    def _rec(name: str):
        def fn(**kwargs: Any) -> dict[str, Any]:
            return {"op": name, **kwargs}
        return fn

    input_mod.MouseButton = MouseButton  # type: ignore[attr-defined]
    input_mod.dispatch_mouse_event = _rec("dispatch_mouse_event")  # type: ignore[attr-defined]
    input_mod.dispatch_key_event = _rec("dispatch_key_event")  # type: ignore[attr-defined]
    input_mod.insert_text = _rec("insert_text")  # type: ignore[attr-defined]

    dom_mod.BackendNodeId = BackendNodeId  # type: ignore[attr-defined]
    dom_mod.scroll_into_view_if_needed = _rec("scroll_into_view_if_needed")  # type: ignore[attr-defined]
    dom_mod.get_box_model = _rec("get_box_model")  # type: ignore[attr-defined]
    dom_mod.resolve_node = _rec("resolve_node")  # type: ignore[attr-defined]

    page_mod.capture_screenshot = _rec("capture_screenshot")  # type: ignore[attr-defined]
    page_mod.start_screencast = _rec("start_screencast")  # type: ignore[attr-defined]
    page_mod.stop_screencast = _rec("stop_screencast")  # type: ignore[attr-defined]
    page_mod.screencast_frame_ack = _rec("screencast_frame_ack")  # type: ignore[attr-defined]
    page_mod.ScreencastFrame = object  # type: ignore[attr-defined]

    cdp_mod.input_ = input_mod  # type: ignore[attr-defined]
    cdp_mod.dom = dom_mod  # type: ignore[attr-defined]
    cdp_mod.page = page_mod  # type: ignore[attr-defined]
    zd_mod.cdp = cdp_mod  # type: ignore[attr-defined]
    zd_mod.Browser = object  # type: ignore[attr-defined]
    zd_mod.Tab = object  # type: ignore[attr-defined]

    sys.modules["zendriver"] = zd_mod
    sys.modules["zendriver.cdp"] = cdp_mod

    with tempfile.NamedTemporaryFile("w", suffix=".py", delete=False) as tmp:
        tmp.write(py_source)
        tmp_path = tmp.name

    try:
        spec = importlib.util.spec_from_file_location("zendriver_worker_test_mod", tmp_path)
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod
    finally:
        Path(tmp_path).unlink(missing_ok=True)


WORKER_MOD = _load_worker_module()


class FakeTab:
    def __init__(
        self,
        selection_text: str = "",
        target_id: str = "t-1",
        opener_id: str | None = None,
        url: str = "https://example.com",
        title: str = "Example",
    ) -> None:
        self.sent: list[dict[str, Any]] = []
        self.selection_text = selection_text
        self.closed = False
        self.target = types.SimpleNamespace(
            target_id=target_id,
            opener_id=opener_id,
            url=url,
            title=title,
        )

    async def send(self, cmd: dict[str, Any]) -> Any:
        self.sent.append(cmd)
        return None

    async def sleep(self, _s: float) -> None:
        return None

    async def update_target(self) -> None:
        return None

    async def close(self) -> None:
        self.closed = True

    async def evaluate(self, _expr: str, await_promise: bool = False) -> Any:
        return self.selection_text

    def add_handler(self, _event_type: Any, _handler: Any) -> None:
        return None


class WorkerUnitTests(unittest.TestCase):
    def _make_worker(self, tab: FakeTab) -> tuple[Any, Any]:
        w = WORKER_MOD.BrowserWorker("/usr/bin/true", "/tmp/zd-u", True)
        w.browser = types.SimpleNamespace(tabs=[tab])
        sess = WORKER_MOD.SessionState("sess-1", "/tmp/zd-s", tab)
        w.sessions["sess-1"] = sess

        async def noop_capture(_sess: Any, _tab: Any) -> None:
            return None

        w._capture_fallback_frame = noop_capture
        return w, sess

    def test_resolve_char_key(self) -> None:
        self.assertEqual(WORKER_MOD._resolve_char_key("a"), ("a", "KeyA", 65, 0))
        self.assertEqual(WORKER_MOD._resolve_char_key("A"), ("A", "KeyA", 65, 8))
        self.assertEqual(WORKER_MOD._resolve_char_key("7"), ("7", "Digit7", 55, 0))
        self.assertEqual(WORKER_MOD._resolve_char_key("!"), ("!", "Digit1", 49, 8))
        self.assertEqual(WORKER_MOD._resolve_char_key(chr(96)), (chr(96), "Backquote", 192, 0))
        self.assertIsNone(WORKER_MOD._resolve_char_key("🚀"))

    def test_timing_samplers_within_bounds(self) -> None:
        for _ in range(100):
            self.assertTrue(0.028 <= WORKER_MOD._sample_click_hold_s() <= 0.165)
            self.assertTrue(0.030 <= WORKER_MOD._sample_key_hold_s() <= 0.155)
            self.assertTrue(0.032 <= WORKER_MOD._sample_iki_s("a", "b") <= 0.600)

    def test_dispatch_click_buttons_and_hold_replay(self) -> None:
        tab = FakeTab()
        w, _ = self._make_worker(tab)
        t0 = time.monotonic()
        asyncio.run(w._dispatch_click(tab, 120.0, 240.0, button="left", click_count=1, hold_ms=45.0))
        elapsed_ms = (time.monotonic() - t0) * 1000.0
        self.assertGreaterEqual(elapsed_ms, 38.0)

        ops = [(e["type_"], e.get("buttons")) for e in tab.sent]
        self.assertEqual(ops, [("mouseMoved", None), ("mousePressed", 1), ("mouseReleased", 0)])

        tab.sent.clear()
        asyncio.run(w._dispatch_click(tab, 10.0, 20.0, button="right", click_count=1, hold_ms=10.0))
        self.assertEqual(tab.sent[1]["buttons"], 2)
        self.assertEqual(tab.sent[2]["buttons"], 0)

    def test_dispatch_key_shortcuts_emit_cdp_commands(self) -> None:
        tab = FakeTab()
        w, _ = self._make_worker(tab)
        expected = [
            ("a", 2, ["selectAll"]),
            ("c", 2, ["copy"]),
            ("x", 2, ["cut"]),
            ("v", 2, ["paste"]),
            ("z", 2, ["undo"]),
            ("z", 2 | 8, ["redo"]),
            ("y", 2, ["redo"]),
        ]
        for key, mods, cmds in expected:
            tab.sent.clear()
            asyncio.run(w._dispatch_key(tab, key, modifiers=mods, hold_ms=5.0))
            types_sent = [e["type_"] for e in tab.sent]
            self.assertEqual(types_sent, ["rawKeyDown", "keyUp"])
            self.assertEqual(tab.sent[0]["commands"], cmds)

    def test_human_input_text_modes(self) -> None:
        # 1) instant=True -> single insert_text
        tab = FakeTab()
        w, sess = self._make_worker(tab)
        asyncio.run(w.handle_human_input(sess, {"kind": "text", "text": "pasted!", "instant": True}))
        self.assertEqual(tab.sent, [{"op": "insert_text", "text": "pasted!"}])

        # 2) recorded keystrokes -> replays each keystroke
        tab = FakeTab()
        w, sess = self._make_worker(tab)
        asyncio.run(
            w.handle_human_input(
                sess,
                {
                    "kind": "text",
                    "text": "ab",
                    "instant": False,
                    "keystrokes": [
                        {"key": "a", "code": "KeyA", "text": "a", "modifiers": 0, "delayMs": 0, "holdMs": 10},
                        {"key": "b", "code": "KeyB", "text": "b", "modifiers": 0, "delayMs": 20, "holdMs": 10},
                    ],
                },
            )
        )
        key_downs = [e["key"] for e in tab.sent if e["op"] == "dispatch_key_event" and e["type_"] == "rawKeyDown"]
        self.assertEqual(key_downs, ["a", "b"])

        # 3) default (no keystrokes, instant=False) -> _type_human with emoji fallback
        tab = FakeTab()
        w, sess = self._make_worker(tab)
        asyncio.run(w.handle_human_input(sess, {"kind": "text", "text": "H🚀", "instant": False}))
        self.assertTrue(any(e.get("op") == "dispatch_key_event" and e.get("key") == "H" for e in tab.sent))
        self.assertTrue(any(e.get("op") == "insert_text" and e.get("text") == "🚀" for e in tab.sent))

    def test_ctrl_c_returns_copied_text(self) -> None:
        tab = FakeTab(selection_text="copied value")
        w, sess = self._make_worker(tab)
        res = asyncio.run(
            w.handle_human_input(sess, {"kind": "key", "key": "c", "code": "KeyC", "modifiers": 2})
        )
        self.assertEqual(res.get("copiedText"), "copied value")

    def test_multi_session_tab_isolation_and_popup_adoption(self) -> None:
        tab_a = FakeTab(target_id="t-a", url="https://a.example")
        tab_b = FakeTab(target_id="t-b", url="https://b.example")
        popup_a = FakeTab(target_id="t-a-popup", opener_id="t-a", url="https://a.example/popup")

        w = WORKER_MOD.BrowserWorker("/usr/bin/true", "/tmp/zd-u", True)
        w.browser = types.SimpleNamespace(tabs=[tab_a, tab_b, popup_a])
        sess_a = WORKER_MOD.SessionState("sess-a", "/tmp/zd-sa", tab_a)
        sess_b = WORKER_MOD.SessionState("sess-b", "/tmp/zd-sb", tab_b)
        w.sessions["sess-a"] = sess_a
        w.sessions["sess-b"] = sess_b

        res_a = asyncio.run(w.handle_command(sess_a, {"cmd": "tabs"}))
        res_b = asyncio.run(w.handle_command(sess_b, {"cmd": "tabs"}))
        self.assertEqual([t["url"] for t in res_a["tabs"]], ["https://a.example", "https://a.example/popup"])
        self.assertEqual([t["url"] for t in res_b["tabs"]], ["https://b.example"])

        asyncio.run(w.close_session("sess-a"))
        self.assertTrue(tab_a.closed)
        self.assertTrue(popup_a.closed)
        self.assertFalse(tab_b.closed)

    def test_build_browser_args_sets_x11_only_on_linux(self) -> None:
        with patch.object(sys, "platform", "linux"):
            linux_args = WORKER_MOD._build_browser_args(ignore_gpu_blocklist=False)
        with patch.object(sys, "platform", "darwin"):
            mac_args = WORKER_MOD._build_browser_args(ignore_gpu_blocklist=False)

        self.assertIn("--ozone-platform=x11", linux_args)
        self.assertNotIn("--ozone-platform=x11", mac_args)

    def test_build_browser_args_gpu_detection(self) -> None:
        with_gpu = WORKER_MOD._build_browser_args(ignore_gpu_blocklist=True, has_dri=True)
        self.assertIn("--ignore-gpu-blocklist", with_gpu)
        self.assertIn("--use-gl=angle", with_gpu)
        self.assertIn("--use-angle=gl-egl", with_gpu)

        no_gpu = WORKER_MOD._build_browser_args(ignore_gpu_blocklist=True, has_dri=False)
        self.assertIn("--ignore-gpu-blocklist", no_gpu)
        self.assertNotIn("--use-gl=angle", no_gpu)
        self.assertNotIn("--use-angle=gl-egl", no_gpu)

        disabled = WORKER_MOD._build_browser_args(ignore_gpu_blocklist=False, has_dri=True)
        self.assertNotIn("--ignore-gpu-blocklist", disabled)
        self.assertNotIn("--use-gl=angle", disabled)

    def test_ensure_screencast_retries_fallback_frame_until_captured(self) -> None:
        tab = FakeTab()
        w, sess = self._make_worker(tab)
        attempts = 0

        async def flaky_capture(s: Any, _t: Any) -> None:
            nonlocal attempts
            attempts += 1
            if attempts == 2:
                s.frame_seq = 1
                s.latest_frame = {"sequence": 1}

        w._capture_fallback_frame = flaky_capture

        # First call starts screencast and tries fallback capture (fails -> latest_frame still None)
        asyncio.run(w._ensure_screencast(sess, "thumbnail"))
        self.assertEqual(attempts, 1)
        self.assertIsNone(sess.latest_frame)

        # Second call does not restart screencast, but retries fallback capture until a frame exists
        asyncio.run(w._ensure_screencast(sess, "thumbnail"))
        self.assertEqual(attempts, 2)
        self.assertEqual(sess.latest_frame, {"sequence": 1})

        # Third call skips fallback capture now that latest_frame is populated
        asyncio.run(w._ensure_screencast(sess, "thumbnail"))
        self.assertEqual(attempts, 2)
        starts = [e for e in tab.sent if e.get("op") == "start_screencast"]
        self.assertEqual(len(starts), 1)


class TakeoverTriggerTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(temp_dir.cleanup)
        self.worker = WORKER_MOD.BrowserWorker("", "", False)
        self.rule = {
            "id": "verify", "action": "takeover",
            "when": {"hostname": "example.com", "visibleSelector": "#verify"},
        }
        self.tab = FakeTab()
        self.session = WORKER_MOD.SessionState("session", temp_dir.name, self.tab, [self.rule])
        self.worker.sessions["session"] = self.session
        self.worker._tab = lambda s: s.active_tab
        self.worker._match_trigger = AsyncMock(return_value=None)
        self.worker.handle_command = AsyncMock(return_value={"ok": True, "url": "", "title": ""})

    async def test_post_command_trigger_blocks_queued_command_and_requires_handback(self) -> None:
        self.worker._match_trigger.side_effect = [None, self.rule]
        first, queued = await asyncio.gather(
            self.worker.run_command(self.session, {"cmd": "click"}),
            self.worker.run_command(self.session, {"cmd": "type"}),
        )
        trigger = first["interruption"]["trigger"]
        self.assertTrue(first["interruption"]["commandRan"])
        self.assertEqual(queued["interruption"], {"trigger": trigger, "commandRan": False})
        self.worker.handle_command.assert_awaited_once_with(self.session, {"cmd": "click"})

        self.worker._match_trigger.side_effect = None
        self.worker._match_trigger.return_value = self.rule
        await self.worker.set_control_mode(self.session, "agent", None)
        self.assertEqual(self.session.control_mode, "human")
        await self.worker.set_control_mode(self.session, "agent", "00000000-0000-0000-0000-000000000000")
        self.assertEqual(self.session.control_mode, "human")
        with self.assertRaisesRegex(RuntimeError, "still matches"):
            await self.worker.set_control_mode(self.session, "agent", trigger["id"])
        self.assertEqual(self.session.control_mode, "human")

        self.worker._match_trigger.return_value = None
        resumed = await self.worker.set_control_mode(self.session, "agent", trigger["id"])
        self.assertEqual(resumed, {"controlMode": "agent", "controlRevision": 2, "trigger": None})
        result = await self.worker.run_command(self.session, {"cmd": "snapshot"})
        self.assertTrue(result["ok"])
        self.assertNotIn("interruption", result)

    async def test_idle_trigger_stops_agent_without_an_open_preview(self) -> None:
        self.worker._match_trigger.return_value = self.rule
        watch = asyncio.create_task(self.worker._watch_triggers(self.session))
        try:
            await asyncio.wait_for(self.session.frame_event.wait(), timeout=2)
            self.assertEqual(self.session.trigger["ruleId"], "verify")
            result = await self.worker.run_command(self.session, {"cmd": "click"})
            self.assertFalse(result["interruption"]["commandRan"])
            self.worker.handle_command.assert_not_awaited()
        finally:
            watch.cancel()
            await asyncio.gather(watch, return_exceptions=True)

    async def test_trigger_interrupts_in_flight_wait(self) -> None:
        started = asyncio.Event()

        async def wait_for_page(*_args: Any) -> None:
            started.set()
            await asyncio.Future()

        self.worker.handle_command.side_effect = wait_for_page
        watch = asyncio.create_task(self.worker._watch_triggers(self.session))
        command = asyncio.create_task(self.worker.run_command(self.session, {"cmd": "wait"}))
        try:
            await asyncio.wait_for(started.wait(), timeout=2)
            self.worker._match_trigger.return_value = self.rule
            result = await asyncio.wait_for(command, timeout=2)
            self.assertEqual(result["interruption"]["trigger"]["ruleId"], "verify")
            self.assertFalse(self.session.cmd_lock.locked())
        finally:
            watch.cancel()
            command.cancel()
            await asyncio.gather(watch, command, return_exceptions=True)

    async def test_manual_takeover_interrupts_wait_and_ignores_stale_trigger_id(self) -> None:
        started = asyncio.Event()

        async def wait_for_page(*_args: Any) -> None:
            started.set()
            await asyncio.Future()

        self.worker.handle_command.side_effect = wait_for_page
        command = asyncio.create_task(self.worker.run_command(self.session, {"cmd": "wait"}))
        try:
            await asyncio.wait_for(started.wait(), timeout=2)
            await self.worker.set_control_mode(self.session, "human", None)
            result = await asyncio.wait_for(command, timeout=2)
            self.assertIsNone(result["interruption"]["trigger"])
            self.assertEqual(self.session.control_mode, "human")

            # Stale expectedTriggerId should not release a manual takeover.
            state = await self.worker.set_control_mode(
                self.session, "agent", "00000000-0000-0000-0000-000000000000",
            )
            self.assertEqual(state["controlMode"], "human")

            # Explicit manual handback succeeds.
            state = await self.worker.set_control_mode(self.session, "agent", None)
            self.assertEqual(state["controlMode"], "agent")
        finally:
            command.cancel()
            await asyncio.gather(command, return_exceptions=True)

    async def test_handle_preview_long_polls_once_trigger_revision_observed(self) -> None:
        self.worker._ensure_screencast = AsyncMock()
        self.session.trigger = {"id": "00000000-0000-0000-0000-000000000001", "ruleId": "verify", "action": "takeover"}
        self.session.update_control_mode("human")  # control_revision == 1

        # Unseen control revision returns immediately without waiting.
        t0 = time.monotonic()
        res = await self.worker.handle_preview(
            "session", {"afterSequence": 0, "afterControlRevision": 0, "waitMs": 500, "size": "thumbnail"},
        )
        self.assertLess(time.monotonic() - t0, 0.2)
        self.assertEqual(res["control"]["controlRevision"], 1)

        # Already-observed control revision long-polls instead of busy-looping.
        t1 = time.monotonic()
        res2 = await self.worker.handle_preview(
            "session", {"afterSequence": 0, "afterControlRevision": 1, "waitMs": 200, "size": "thumbnail"},
        )
        self.assertGreaterEqual(time.monotonic() - t1, 0.15)
        self.assertIsNone(res2["frame"])

    async def test_match_trigger_handles_index_and_ignores_booleans(self) -> None:
        worker = WORKER_MOD.BrowserWorker("", "", False)
        tab = FakeTab()
        tab.evaluate = AsyncMock(return_value=0)
        self.assertEqual(await worker._match_trigger(self.session, tab), self.rule)

        tab.evaluate = AsyncMock(return_value=-1)
        self.assertIsNone(await worker._match_trigger(self.session, tab))

        tab.evaluate = AsyncMock(return_value=True)
        self.assertIsNone(await worker._match_trigger(self.session, tab))


if __name__ == "__main__":
    unittest.main()
