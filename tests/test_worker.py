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
    def __init__(self, selection_text: str = "", challenge: list[Any] | None = None) -> None:
        self.sent: list[dict[str, Any]] = []
        self.selection_text = selection_text
        # Sequence of probe results returned for CHALLENGE_PROBE_JS (then None forever)
        self.challenge: list[Any] = list(challenge or [])
        self.target = types.SimpleNamespace(url="https://example.com", title="Example")

    async def send(self, cmd: dict[str, Any]) -> Any:
        self.sent.append(cmd)
        return None

    async def sleep(self, _s: float) -> None:
        return None

    async def get(self, url: str, new_tab: bool = False) -> Any:
        self.target = types.SimpleNamespace(url=url, title="Example")
        return self

    async def update_target(self) -> None:
        return None

    async def evaluate(self, expr: str, await_promise: bool = False) -> Any:
        if "/*challenge-probe*/" in expr:
            return self.challenge.pop(0) if self.challenge else None
        return self.selection_text


class WorkerUnitTests(unittest.TestCase):
    def _make_worker(self, tab: FakeTab) -> Any:
        w = WORKER_MOD.SessionWorker("/usr/bin/true", "/tmp/zd-u", "/tmp/zd-s", True)
        w.browser = types.SimpleNamespace(tabs=[tab])
        w.active_tab = tab

        async def noop_capture(_tab: Any) -> None:
            return None

        w._capture_fallback_frame = noop_capture
        return w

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
        w = self._make_worker(tab)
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
        w = self._make_worker(tab)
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
        w = self._make_worker(tab)
        asyncio.run(w.handle_human_input({"kind": "text", "text": "pasted!", "instant": True}))
        self.assertEqual(tab.sent, [{"op": "insert_text", "text": "pasted!"}])

        # 2) recorded keystrokes -> replays each keystroke
        tab = FakeTab()
        w = self._make_worker(tab)
        asyncio.run(
            w.handle_human_input(
                {
                    "kind": "text",
                    "text": "ab",
                    "instant": False,
                    "keystrokes": [
                        {"key": "a", "code": "KeyA", "text": "a", "modifiers": 0, "delayMs": 0, "holdMs": 10},
                        {"key": "b", "code": "KeyB", "text": "b", "modifiers": 0, "delayMs": 20, "holdMs": 10},
                    ],
                }
            )
        )
        key_downs = [e["key"] for e in tab.sent if e["op"] == "dispatch_key_event" and e["type_"] == "rawKeyDown"]
        self.assertEqual(key_downs, ["a", "b"])

        # 3) default (no keystrokes, instant=False) -> _type_human with emoji fallback
        tab = FakeTab()
        w = self._make_worker(tab)
        asyncio.run(w.handle_human_input({"kind": "text", "text": "H🚀", "instant": False}))
        self.assertTrue(any(e.get("op") == "dispatch_key_event" and e.get("key") == "H" for e in tab.sent))
        self.assertTrue(any(e.get("op") == "insert_text" and e.get("text") == "🚀" for e in tab.sent))

    def test_ctrl_c_returns_copied_text(self) -> None:
        tab = FakeTab(selection_text="copied value")
        w = self._make_worker(tab)
        res = asyncio.run(
            w.handle_human_input({"kind": "key", "key": "c", "code": "KeyC", "modifiers": 2})
        )
        self.assertEqual(res.get("copiedText"), "copied value")

    def test_page_meta_reports_anti_bot_challenge(self) -> None:
        tab = FakeTab(challenge=[{"vendor": "kasada", "status": 429, "bodyLen": 0}])
        w = self._make_worker(tab)
        meta = asyncio.run(w._page_meta())
        self.assertEqual(meta["challenge"], {"vendor": "kasada", "status": 429})

        tab = FakeTab()  # probe returns None -> no challenge key
        w = self._make_worker(tab)
        self.assertNotIn("challenge", asyncio.run(w._page_meta()))

    def test_page_meta_tolerates_malformed_probe(self) -> None:
        tab = FakeTab(challenge=[{"vendor": "cloudflare", "status": "x"}])
        w = self._make_worker(tab)
        self.assertEqual(asyncio.run(w._page_meta())["challenge"], {"vendor": "cloudflare", "status": 0})

    def test_goto_waits_for_challenge_to_clear_then_returns_meta(self) -> None:
        tab = FakeTab(challenge=[{"vendor": "cloudflare", "status": 403, "bodyLen": 0}] * 2)
        tab.target = types.SimpleNamespace(url="https://example.com/login", title="Example")
        w = self._make_worker(tab)
        res = asyncio.run(w.handle_command({"cmd": "goto", "url": "example.com/login"}))
        self.assertTrue(res["ok"])
        self.assertEqual(res["url"], "https://example.com/login")
        self.assertNotIn("challenge", res)  # cleared while waiting

    def test_goto_returns_persistent_challenge(self) -> None:
        tab = FakeTab(challenge=[{"vendor": "kasada", "status": 429, "bodyLen": 0}] * 50)
        w = self._make_worker(tab)
        w.challenge_wait_s = 0.0  # do not wait in tests
        res = asyncio.run(w.handle_command({"cmd": "goto", "url": "https://www.chewy.com/"}))
        self.assertEqual(res["challenge"], {"vendor": "kasada", "status": 429})
        # The bounded wait gave up after the first probe.
        self.assertLess(len(tab.challenge), 50)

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


if __name__ == "__main__":
    unittest.main()
