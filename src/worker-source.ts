// Embedded Python Zendriver worker daemon.
// Written to host plugin runtime storage at startup so dist/host.js is 100% self-contained.

export const WORKER_VERSION = "0.2.5";

export const WORKER_PY = String.raw`#!/usr/bin/env python3
"""BB Zendriver host worker — JSON-RPC over newline-delimited stdin/stdout."""

from __future__ import annotations

import argparse
import asyncio
import base64
import json
import math
import os
import random
import struct
import sys
import time
import uuid
from pathlib import Path
from typing import Any

import zendriver as zd
from zendriver import cdp

INTERACTIVE_ROLES = {
    "button",
    "link",
    "textbox",
    "searchbox",
    "combobox",
    "listbox",
    "option",
    "checkbox",
    "radio",
    "switch",
    "tab",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "slider",
    "spinbutton",
    "treeitem",
    "gridcell",
    "summary",
}

SEMANTIC_ROLES = {
    "heading",
    "navigation",
    "main",
    "banner",
    "contentinfo",
    "complementary",
    "form",
    "region",
    "dialog",
    "alert",
    "alertdialog",
    "status",
    "article",
    "list",
    "listitem",
    "table",
    "row",
    "cell",
    "columnheader",
    "rowheader",
    "img",
    "paragraph",
    "StaticText",
}

KEY_MAP: dict[str, tuple[str, str, int, str]] = {
    # key_name: (key, code, windows_virtual_key_code, text)
    "Enter": ("Enter", "Enter", 13, "\r"),
    "Return": ("Enter", "Enter", 13, "\r"),
    "Tab": ("Tab", "Tab", 9, ""),
    "Backspace": ("Backspace", "Backspace", 8, ""),
    "Delete": ("Delete", "Delete", 46, ""),
    "Escape": ("Escape", "Escape", 27, ""),
    "Esc": ("Escape", "Escape", 27, ""),
    "Space": (" ", "Space", 32, " "),
    "ArrowUp": ("ArrowUp", "ArrowUp", 38, ""),
    "ArrowDown": ("ArrowDown", "ArrowDown", 40, ""),
    "ArrowLeft": ("ArrowLeft", "ArrowLeft", 37, ""),
    "ArrowRight": ("ArrowRight", "ArrowRight", 39, ""),
    "Home": ("Home", "Home", 36, ""),
    "End": ("End", "End", 35, ""),
    "PageUp": ("PageUp", "PageUp", 33, ""),
    "PageDown": ("PageDown", "PageDown", 34, ""),
}

# Printable ASCII -> (code, windows_virtual_key_code, needs_shift) for US QWERTY
_PUNCT_MAP: dict[str, tuple[str, int, bool]] = {
    " ": ("Space", 32, False),
    "-": ("Minus", 189, False),
    "_": ("Minus", 189, True),
    "=": ("Equal", 187, False),
    "+": ("Equal", 187, True),
    "[": ("BracketLeft", 219, False),
    "{": ("BracketLeft", 219, True),
    "]": ("BracketRight", 221, False),
    "}": ("BracketRight", 221, True),
    "\\": ("Backslash", 220, False),
    "|": ("Backslash", 220, True),
    ";": ("Semicolon", 186, False),
    ":": ("Semicolon", 186, True),
    "'": ("Quote", 222, False),
    '"': ("Quote", 222, True),
    chr(96): ("Backquote", 192, False),
    "~": ("Backquote", 192, True),
    ",": ("Comma", 188, False),
    "<": ("Comma", 188, True),
    ".": ("Period", 190, False),
    ">": ("Period", 190, True),
    "/": ("Slash", 191, False),
    "?": ("Slash", 191, True),
    "!": ("Digit1", 49, True),
    "@": ("Digit2", 50, True),
    "#": ("Digit3", 51, True),
    "$": ("Digit4", 52, True),
    "%": ("Digit5", 53, True),
    "^": ("Digit6", 54, True),
    "&": ("Digit7", 55, True),
    "*": ("Digit8", 56, True),
    "(": ("Digit9", 57, True),
    ")": ("Digit0", 48, True),
}


def _resolve_char_key(ch: str) -> tuple[str, str, int, int] | None:
    """Resolve a single printable ASCII character to (key, code, vk, modifiers)."""
    if "a" <= ch <= "z":
        return ch, f"Key{ch.upper()}", ord(ch.upper()), 0
    if "A" <= ch <= "Z":
        return ch, f"Key{ch}", ord(ch), 8  # Shift
    if "0" <= ch <= "9":
        return ch, f"Digit{ch}", ord(ch), 0
    if ch in _PUNCT_MAP:
        code, vk, shifted = _PUNCT_MAP[ch]
        return ch, code, vk, 8 if shifted else 0
    return None


def _sample_lognormal_s(median_ms: float, sigma: float, lo_ms: float, hi_ms: float) -> float:
    """Sample a positive duration (in seconds) from a clamped log-normal distribution."""
    ms = random.lognormvariate(math.log(median_ms), sigma)
    return max(lo_ms, min(hi_ms, ms)) / 1000.0


def _sample_click_hold_s() -> float:
    """Typical human mouse click hold duration (~68ms median, log-normal)."""
    return _sample_lognormal_s(68.0, 0.32, 28.0, 165.0)


def _sample_key_hold_s() -> float:
    """Typical human key hold duration (~78ms median, Dhakal et al. 136M Keystrokes)."""
    return _sample_lognormal_s(78.0, 0.28, 30.0, 155.0)


def _sample_iki_s(prev_ch: str, ch: str) -> float:
    """Sample realistic inter-key interval (seconds) based on character context."""
    if prev_ch and ch == prev_ch:
        median = 72.0
    elif ch == " " or prev_ch == " ":
        median = 122.0
    elif ch.isupper() or (ch and not ch.isalnum()):
        median = 128.0
    else:
        median = 102.0
    delay = _sample_lognormal_s(median, 0.34, 32.0, 310.0)
    # Occasional brief human hesitation (~4% of keystrokes)
    if random.random() < 0.04:
        delay += random.uniform(0.11, 0.28)
    return delay


def log(msg: str) -> None:
    sys.stderr.write(f"[zendriver-worker] {msg}\n")
    sys.stderr.flush()


def jpeg_dimensions(data: bytes) -> tuple[int, int]:
    """Parse width/height from a JPEG byte stream without external dependencies."""
    i = 2
    n = len(data)
    while i < n - 9:
        if data[i] != 0xFF:
            i += 1
            continue
        while i < n and data[i] == 0xFF:
            i += 1
        if i >= n:
            break
        marker = data[i]
        i += 1
        if marker in (0xD8, 0xD9, 0x01) or (0xD0 <= marker <= 0xD7):
            continue
        if i + 2 > n:
            break
        seg_len = struct.unpack(">H", data[i : i + 2])[0]
        if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
            if i + 7 <= n:
                height, width = struct.unpack(">HH", data[i + 3 : i + 7])
                return int(width), int(height)
            break
        i += seg_len
    return 1280, 720


def ax_str(val: Any) -> str:
    if val is None:
        return ""
    if hasattr(val, "value"):
        val = val.value
    if val is None:
        return ""
    return str(val).strip()


def _has_dri_render_node(dri_dir: Path = Path("/dev/dri")) -> bool:
    """Return True if a readable+writable Linux DRI render node exists."""
    if sys.platform != "linux" or not dri_dir.is_dir():
        return False
    try:
        for node in sorted(dri_dir.glob("renderD*")):
            if os.access(node, os.R_OK | os.W_OK):
                return True
    except OSError:
        return False
    return False


def _build_browser_args(ignore_gpu_blocklist: bool, has_dri: bool | None = None) -> list[str]:
    """Build Chrome launch args, enabling hardware ANGLE EGL on Linux when DRI is accessible."""
    browser_args = [
        "--window-size=1280,720",
        "--no-first-run",
        "--no-default-browser-check",
    ]
    if sys.platform == "linux":
        browser_args.append("--ozone-platform=x11")
    if ignore_gpu_blocklist:
        browser_args.append("--ignore-gpu-blocklist")
        if has_dri if has_dri is not None else _has_dri_render_node():
            browser_args.extend(["--use-gl=angle", "--use-angle=gl-egl"])
    return browser_args


def _target_id(tab: zd.Tab) -> str:
    if tab.target is not None and tab.target.target_id is not None:
        return str(tab.target.target_id)
    return str(id(tab))


class SessionState:
    def __init__(
        self, session_id: str, screenshot_dir: str, initial_tab: zd.Tab,
        triggers: list[dict[str, Any]] | None = None,
    ) -> None:
        self.session_id = session_id
        self.screenshot_dir = Path(screenshot_dir)
        self.screenshot_dir.mkdir(parents=True, exist_ok=True)
        self.tab_ids: list[str] = [_target_id(initial_tab)]
        self.active_tab: zd.Tab | None = initial_tab
        self.ref_map: dict[str, int] = {}
        self.shot_counter = 0
        self.cmd_lock = asyncio.Lock()
        self.triggers = triggers or []
        self.trigger_watch: asyncio.Task[None] | None = None
        self.control_mode = "agent"
        self.control_revision = 0
        self.trigger: dict[str, str] | None = None
        self.human_control = asyncio.Event()
        self.interruptible_command = False

        # Screencast / live preview state
        self.frame_seq = 0
        self.latest_frame: dict[str, Any] | None = None
        self.frame_event = asyncio.Event()
        self.screencast_tab_id: str | None = None
        self.screencast_width: int = 0
        self.screencast_handler_tabs: set[str] = set()

    def control_state(self) -> dict[str, Any]:
        return {
            "controlMode": self.control_mode,
            "controlRevision": self.control_revision,
            "trigger": self.trigger,
        }

    def update_control_mode(self, mode: str) -> None:
        if self.control_mode == mode:
            return
        self.control_mode = mode
        self.control_revision += 1
        if mode == "human":
            self.human_control.set()
        else:
            self.human_control.clear()
        self.frame_event.set()
        self.frame_event = asyncio.Event()


class BrowserWorker:
    def __init__(
        self,
        chrome_path: str,
        user_data_dir: str,
        ignore_gpu_blocklist: bool,
    ) -> None:
        self.chrome_path = chrome_path
        self.user_data_dir = user_data_dir
        self.ignore_gpu_blocklist = ignore_gpu_blocklist

        self.browser: zd.Browser | None = None
        self.initial_tab_available = True
        self.sessions: dict[str, SessionState] = {}
        self.browser_lock = asyncio.Lock()

    async def start(self) -> None:
        browser_args = _build_browser_args(self.ignore_gpu_blocklist)

        self.browser = await zd.start(
            headless=False,
            sandbox=True,
            browser_executable_path=self.chrome_path,
            user_data_dir=self.user_data_dir,
            browser_args=browser_args,
        )
        if self.browser.main_tab is None:
            await self.browser.get("about:blank")

    async def stop(self) -> None:
        watches = [sess.trigger_watch for sess in self.sessions.values() if sess.trigger_watch]
        for watch in watches:
            watch.cancel()
        await asyncio.gather(*watches, return_exceptions=True)
        self.sessions.clear()
        if self.browser is not None:
            try:
                await self.browser.stop()
            except Exception as exc:
                log(f"error stopping browser: {exc}")
            self.browser = None

    def _get_session(self, session_id: str) -> SessionState:
        sess = self.sessions.get(session_id)
        if sess is None:
            raise RuntimeError(f"Unknown session '{session_id}'")
        return sess

    async def create_session(
        self, session_id: str, screenshot_dir: str, triggers: list[dict[str, Any]] | None = None,
    ) -> dict[str, str]:
        if self.browser is None:
            raise RuntimeError("Browser is not running")
        async with self.browser_lock:
            if session_id in self.sessions:
                raise RuntimeError(f"Session '{session_id}' already exists")

            claimed: set[str] = set()
            for other in self.sessions.values():
                claimed.update(other.tab_ids)

            tab: zd.Tab | None = None
            if (
                self.initial_tab_available
                and self.browser.main_tab is not None
                and self.browser.main_tab in self.browser.tabs
                and _target_id(self.browser.main_tab) not in claimed
            ):
                tab = self.browser.main_tab
                self.initial_tab_available = False
            else:
                self.initial_tab_available = False
                tab = await self.browser.get("about:blank", new_window=True)
                try:
                    conn = self.browser.connection
                    if conn is not None and tab.target is not None and tab.target.target_id is not None:
                        win_id, _ = await conn.send(
                            cdp.browser.get_window_for_target(target_id=tab.target.target_id)
                        )
                        await conn.send(
                            cdp.browser.set_window_bounds(
                                window_id=win_id,
                                bounds=cdp.browser.Bounds(width=1280, height=720),
                            )
                        )
                except Exception as exc:
                    log(f"set_window_bounds skipped: {exc}")

            sess = SessionState(session_id, screenshot_dir, tab, triggers)
            self.sessions[session_id] = sess
        try:
            if sess.triggers:
                selectors = json.dumps([rule["when"]["visibleSelector"] for rule in sess.triggers])
                invalid = await asyncio.wait_for(tab.evaluate(
                    """((selectors) => selectors.findIndex(selector => {
                        try { document.querySelector(selector); return false; }
                        catch { return true; }
                    }))(""" + selectors + ")",
                ), timeout=2)
                if type(invalid) is int and invalid >= 0:
                    raise ValueError(f"Invalid CSS selector in trigger '{sess.triggers[invalid]['id']}'")
            await self._ensure_page_info(sess)
            meta = await self._page_meta(sess)
        except Exception:
            await self.close_session(session_id)
            raise
        if sess.triggers:
            sess.trigger_watch = asyncio.create_task(self._watch_triggers(sess))
        return meta

    async def close_session(self, session_id: str) -> None:
        async with self.browser_lock:
            sess = self.sessions.pop(session_id, None)
            if sess is None:
                return
            if sess.trigger_watch is not None:
                sess.trigger_watch.cancel()
                await asyncio.gather(sess.trigger_watch, return_exceptions=True)
            tabs = self._session_tabs(sess)
            for t in tabs:
                try:
                    await t.send(cdp.page.stop_screencast())
                except Exception:
                    pass
                try:
                    await t.close()
                except Exception as exc:
                    log(f"error closing tab for session {session_id}: {exc}")

    def _session_tabs(self, sess: SessionState) -> list[zd.Tab]:
        if self.browser is None:
            raise RuntimeError("Browser is not running")
        live_by_id: dict[str, zd.Tab] = {_target_id(t): t for t in self.browser.tabs}
        sess.tab_ids = [tid for tid in sess.tab_ids if tid in live_by_id]
        owned = set(sess.tab_ids)

        claimed_by_others: set[str] = set()
        for other in self.sessions.values():
            if other is not sess:
                claimed_by_others.update(other.tab_ids)

        # Adopt popups / target=_blank tabs opened by any tab in this session
        changed = True
        while changed:
            changed = False
            for tid, t in live_by_id.items():
                if tid in owned or tid in claimed_by_others:
                    continue
                opener = getattr(t.target, "opener_id", None) if t.target is not None else None
                if opener is not None and str(opener) in owned:
                    sess.tab_ids.append(tid)
                    owned.add(tid)
                    changed = True

        return [live_by_id[tid] for tid in sess.tab_ids if tid in live_by_id]

    def _tab(self, sess: SessionState) -> zd.Tab:
        tabs = self._session_tabs(sess)
        if sess.active_tab is not None and sess.active_tab in tabs:
            return sess.active_tab
        if tabs:
            sess.active_tab = tabs[-1]
            return sess.active_tab
        raise RuntimeError("No open browser tabs in this session")

    async def _ensure_page_info(self, sess: SessionState) -> None:
        tab = self._tab(sess)
        try:
            await tab.update_target()
        except Exception:
            pass

    async def _page_meta(self, sess: SessionState) -> dict[str, str]:
        tab = self._tab(sess)
        url = ""
        title = ""
        try:
            await tab.update_target()
            if tab.target is not None:
                url = str(tab.target.url or "")[:2000]
                title = str(tab.target.title or "")[:300]
        except Exception:
            pass
        if not url:
            try:
                url = str(await tab.evaluate("location.href", await_promise=False) or "")[:2000]
            except Exception:
                url = "about:blank"
        if not title:
            try:
                title = str(await tab.evaluate("document.title", await_promise=False) or "")[:300]
            except Exception:
                title = ""
        return {"url": url, "title": title}

    async def _capture_fallback_frame(self, sess: SessionState, tab: zd.Tab) -> None:
        try:
            b64 = await tab.send(cdp.page.capture_screenshot(format_="jpeg", quality=65))
            raw = base64.b64decode(b64)
            w, h = jpeg_dimensions(raw)
            meta = await self._page_meta(sess)
            sess.frame_seq += 1
            sess.latest_frame = {
                "sequence": sess.frame_seq,
                "mimeType": "image/jpeg",
                "data": b64,
                "width": w,
                "height": h,
                "url": meta["url"],
                "title": meta["title"],
            }
            sess.frame_event.set()
            sess.frame_event = asyncio.Event()
        except Exception as exc:
            log(f"fallback frame capture failed: {exc}")

    async def _ensure_screencast(self, sess: SessionState, size: str) -> None:
        tab = self._tab(sess)
        target_width = 1280 if size == "full" else 640
        target_height = 720 if size == "full" else 360
        tab_id = _target_id(tab)

        if tab_id not in sess.screencast_handler_tabs:
            async def on_frame(ev: cdp.page.ScreencastFrame) -> None:
                try:
                    await tab.send(cdp.page.screencast_frame_ack(session_id=ev.session_id))
                except Exception:
                    pass
                w = int(getattr(ev.metadata, "device_width", 1280) or 1280)
                h = int(getattr(ev.metadata, "device_height", 720) or 720)
                url = str(getattr(tab.target, "url", "") or "")[:2000]
                title = str(getattr(tab.target, "title", "") or "")[:300]
                sess.frame_seq += 1
                sess.latest_frame = {
                    "sequence": sess.frame_seq,
                    "mimeType": "image/jpeg",
                    "data": ev.data,
                    "width": w,
                    "height": h,
                    "url": url,
                    "title": title,
                }
                sess.frame_event.set()
                sess.frame_event = asyncio.Event()

            tab.add_handler(cdp.page.ScreencastFrame, on_frame)
            sess.screencast_handler_tabs.add(tab_id)

        if sess.screencast_tab_id != tab_id or sess.screencast_width != target_width:
            try:
                await tab.send(cdp.page.stop_screencast())
            except Exception:
                pass
            await tab.send(
                cdp.page.start_screencast(
                    format_="jpeg",
                    quality=65 if size == "full" else 55,
                    max_width=target_width,
                    max_height=target_height,
                    every_nth_frame=1,
                )
            )
            sess.screencast_tab_id = tab_id
            sess.screencast_width = target_width
            if sess.latest_frame is None:
                await self._capture_fallback_frame(sess, tab)

    async def _match_trigger(
        self, sess: SessionState, tab: zd.Tab | None = None,
    ) -> dict[str, Any] | None:
        if not sess.triggers:
            return None
        target_tab = tab if tab is not None else self._tab(sess)
        expression = """((rules) => rules.findIndex(({ when }) => {
            if (location.hostname !== when.hostname) return false;
            if (when.pathPrefix && !location.pathname.startsWith(when.pathPrefix)) return false;
            for (const element of document.querySelectorAll(when.visibleSelector)) {
                const box = element.getBoundingClientRect();
                if (box.width > 0 && box.height > 0 &&
                    element.checkVisibility({ visibilityProperty: true, opacityProperty: true })) {
                    return true;
                }
            }
            return false;
        }))(""" + json.dumps(sess.triggers) + ")"
        index = await asyncio.wait_for(target_tab.evaluate(expression), timeout=1)
        return sess.triggers[index] if type(index) is int and index >= 0 else None

    async def _check_triggers(self, sess: SessionState) -> None:
        if not sess.triggers or sess.control_mode != "agent":
            return
        revision = sess.control_revision
        try:
            tab = self._tab(sess)
            rule = await self._match_trigger(sess, tab)
        except Exception:
            # Navigation can replace the execution context. Retry on the next check.
            return
        if rule is not None and sess.control_revision == revision and sess.active_tab is tab:
            sess.trigger = {"id": str(uuid.uuid4()), "ruleId": rule["id"], "action": rule["action"]}
            sess.update_control_mode("human")

    async def _watch_triggers(self, sess: SessionState) -> None:
        while True:
            await asyncio.sleep(0.5)
            if sess.interruptible_command:
                await self._check_triggers(sess)
            elif not sess.cmd_lock.locked():
                async with sess.cmd_lock:
                    await self._check_triggers(sess)

    async def set_control_mode(
        self, sess: SessionState, mode: str, expected_trigger_id: str | None,
    ) -> dict[str, Any]:
        if mode == "human":
            sess.update_control_mode(mode)
            return sess.control_state()
        async with sess.cmd_lock:
            if mode == "agent" and sess.trigger is not None:
                if expected_trigger_id != sess.trigger["id"]:
                    return sess.control_state()
                try:
                    match = await self._match_trigger(sess)
                except Exception as exc:
                    raise RuntimeError("Could not check the page. Try handing back again.") from exc
                if match is not None:
                    raise RuntimeError(f"Trigger '{match['id']}' still matches the page.")
                sess.trigger = None
            elif mode == "agent" and expected_trigger_id is not None:
                return sess.control_state()
            sess.update_control_mode(mode)
            return sess.control_state()

    async def _run_interruptible(self, sess: SessionState, action: dict[str, Any]) -> dict[str, Any]:
        sess.interruptible_command = True
        command = asyncio.create_task(self.handle_command(sess, action))
        handoff = asyncio.create_task(sess.human_control.wait())
        try:
            done, _ = await asyncio.wait((command, handoff), return_when=asyncio.FIRST_COMPLETED)
            if command in done:
                return command.result()
            return {"ok": False, "url": "", "title": ""}
        finally:
            sess.interruptible_command = False
            command.cancel()
            handoff.cancel()
            await asyncio.gather(command, handoff, return_exceptions=True)

    async def run_command(self, sess: SessionState, action: dict[str, Any]) -> dict[str, Any]:
        async with sess.cmd_lock:
            await self._check_triggers(sess)
            if sess.control_mode == "human":
                return {
                    "ok": False, "url": "", "title": "",
                    "interruption": {"trigger": sess.trigger, "commandRan": False},
                }
            try:
                if action["cmd"] in ("wait", "eval"):
                    result = await self._run_interruptible(sess, action)
                else:
                    result = await self.handle_command(sess, action)
            except Exception:
                await self._check_triggers(sess)
                if sess.control_mode != "human":
                    raise
                result = {"ok": False, "url": "", "title": ""}
            else:
                await self._check_triggers(sess)
            if sess.control_mode == "human":
                return {**result, "interruption": {"trigger": sess.trigger, "commandRan": True}}
            return result

    async def handle_preview(self, session_id: str, params: dict[str, Any]) -> dict[str, Any]:
        sess = self._get_session(session_id)
        after_seq = int(params.get("afterSequence", 0))
        after_control_rev = params.get("afterControlRevision")
        wait_ms = int(params.get("waitMs", 5000))
        size = str(params.get("size", "thumbnail"))
        await self._ensure_screencast(sess, size)

        if sess.latest_frame is not None and sess.latest_frame["sequence"] > after_seq:
            return {"frame": sess.latest_frame, "control": sess.control_state()}

        control_changed = (
            (after_control_rev is None and sess.trigger is not None)
            or (after_control_rev is not None and sess.control_revision > int(after_control_rev))
        )
        if wait_ms > 0 and not control_changed:
            ev = sess.frame_event
            try:
                await asyncio.wait_for(ev.wait(), timeout=wait_ms / 1000.0)
            except TimeoutError:
                pass

        if sess.latest_frame is not None and sess.latest_frame["sequence"] > after_seq:
            return {"frame": sess.latest_frame, "control": sess.control_state()}
        return {"frame": None, "control": sess.control_state()}

    async def _dispatch_click(
        self,
        tab: zd.Tab,
        x: float,
        y: float,
        button: str = "left",
        click_count: int = 1,
        hold_ms: float | None = None,
    ) -> None:
        btn = cdp.input_.MouseButton(button)
        buttons_mask = 1 if button == "left" else (2 if button == "right" else 4)
        hold_s = (
            max(0.008, min(5.0, float(hold_ms) / 1000.0))
            if hold_ms is not None
            else _sample_click_hold_s()
        )
        await tab.send(cdp.input_.dispatch_mouse_event(type_="mouseMoved", x=x, y=y))
        if hold_ms is None:
            await asyncio.sleep(random.uniform(0.012, 0.032))
        await tab.send(
            cdp.input_.dispatch_mouse_event(
                type_="mousePressed",
                x=x,
                y=y,
                button=btn,
                buttons=buttons_mask,
                click_count=click_count,
            )
        )
        await asyncio.sleep(hold_s)
        await tab.send(
            cdp.input_.dispatch_mouse_event(
                type_="mouseReleased",
                x=x,
                y=y,
                button=btn,
                buttons=0,
                click_count=click_count,
            )
        )

    async def _dispatch_key(
        self,
        tab: zd.Tab,
        key_name: str,
        code: str = "",
        text: str | None = None,
        modifiers: int = 0,
        hold_ms: float | None = None,
    ) -> None:
        vk = 0
        resolved_text = ""
        resolved_code = code
        resolved_key = key_name
        resolved_mods = modifiers

        if key_name in KEY_MAP:
            k, c, mapped_vk, mapped_text = KEY_MAP[key_name]
            resolved_key = k
            resolved_code = code or c
            vk = mapped_vk
            resolved_text = mapped_text if text is None else text
        elif len(key_name) == 1:
            char_info = _resolve_char_key(key_name)
            if char_info is not None:
                k, c, mapped_vk, char_mods = char_info
                resolved_key = k
                resolved_code = code or c
                vk = mapped_vk
                resolved_mods = modifiers | char_mods
                resolved_text = key_name if text is None else text
            else:
                resolved_key = key_name
                resolved_code = code
                vk = ord(key_name.upper()) if ord(key_name) < 128 else 0
                resolved_text = key_name if text is None else text
        else:
            resolved_key = key_name
            resolved_code = code or key_name
            vk = 0
            resolved_text = "" if text is None else text

        # Don't emit text/char when Ctrl (2), Alt (1), or Meta (4) shortcut modifiers are active
        has_shortcut_mod = bool(resolved_mods & (1 | 2 | 4))
        emit_text = "" if has_shortcut_mod else resolved_text

        # Map standard Ctrl editing shortcuts to CDP editing commands so Chromium
        # actually executes selectAll / copy / cut / undo / redo over raw CDP.
        cdp_commands: list[str] | None = None
        if (resolved_mods & 2) and not (resolved_mods & 1):
            low = resolved_key.lower()
            if low == "a":
                cdp_commands = ["selectAll"]
            elif low == "c":
                cdp_commands = ["copy"]
            elif low == "x":
                cdp_commands = ["cut"]
            elif low == "v":
                cdp_commands = ["paste"]
            elif low == "z":
                cdp_commands = ["redo"] if (resolved_mods & 8) else ["undo"]
            elif low == "y":
                cdp_commands = ["redo"]

        hold_s = (
            max(0.005, min(5.0, float(hold_ms) / 1000.0))
            if hold_ms is not None
            else _sample_key_hold_s()
        )

        await tab.send(
            cdp.input_.dispatch_key_event(
                type_="rawKeyDown",
                key=resolved_key,
                code=resolved_code,
                modifiers=resolved_mods,
                windows_virtual_key_code=vk,
                native_virtual_key_code=vk,
                text=emit_text or None,
                unmodified_text=emit_text or None,
                commands=cdp_commands,
            )
        )
        if emit_text:
            await tab.send(
                cdp.input_.dispatch_key_event(
                    type_="char",
                    key=resolved_key,
                    code=resolved_code,
                    modifiers=resolved_mods,
                    windows_virtual_key_code=vk,
                    text=emit_text,
                    unmodified_text=emit_text,
                )
            )
        await asyncio.sleep(hold_s)
        await tab.send(
            cdp.input_.dispatch_key_event(
                type_="keyUp",
                key=resolved_key,
                code=resolved_code,
                modifiers=resolved_mods,
                windows_virtual_key_code=vk,
                native_virtual_key_code=vk,
            )
        )

    async def _type_human(self, tab: zd.Tab, text: str) -> None:
        """Type text character-by-character with realistic human keystroke timing."""
        prev_ch = ""
        for idx, ch in enumerate(text):
            if idx > 0:
                await asyncio.sleep(_sample_iki_s(prev_ch, ch))
            if ch == "\n":
                await self._dispatch_key(tab, "Enter")
            elif ch == "\t":
                await self._dispatch_key(tab, "Tab")
            elif _resolve_char_key(ch) is not None:
                await self._dispatch_key(tab, ch)
            else:
                # Non-ASCII / emoji fallback
                await tab.send(cdp.input_.insert_text(text=ch))
            prev_ch = ch

    async def _point_for_backend_node(self, tab: zd.Tab, backend_node_id: int) -> tuple[float, float]:
        bnid = cdp.dom.BackendNodeId(backend_node_id)
        try:
            await tab.send(cdp.dom.scroll_into_view_if_needed(backend_node_id=bnid))
        except Exception:
            pass
        try:
            box = await tab.send(cdp.dom.get_box_model(backend_node_id=bnid))
            quad = box.content
            if quad and len(quad) >= 8:
                xs = [quad[0], quad[2], quad[4], quad[6]]
                ys = [quad[1], quad[3], quad[5], quad[7]]
                return sum(xs) / 4.0, sum(ys) / 4.0
        except Exception:
            pass
        remote = await tab.send(cdp.dom.resolve_node(backend_node_id=bnid))
        if remote.object_id:
            res = await tab.send(
                cdp.runtime.call_function_on(
                    function_declaration="function() { this.scrollIntoView({block:'center'}); const r = this.getBoundingClientRect(); return {x: r.left + r.width/2, y: r.top + r.height/2}; }",
                    object_id=remote.object_id,
                    return_by_value=True,
                )
            )
            val = res[0].value if res[0] else None
            if isinstance(val, dict) and "x" in val and "y" in val:
                return float(val["x"]), float(val["y"])
        raise RuntimeError(f"Could not resolve coordinates for element (backend_node_id={backend_node_id})")

    async def _build_snapshot(self, sess: SessionState, tab: zd.Tab, max_nodes: int) -> str:
        nodes = await tab.send(cdp.accessibility.get_full_ax_tree())
        by_id: dict[str, Any] = {str(n.node_id): n for n in nodes}
        child_ids_all: set[str] = set()
        for n in nodes:
            for cid in (n.child_ids or []):
                child_ids_all.add(str(cid))
        roots = [n for n in nodes if str(n.node_id) not in child_ids_all]
        if not roots and nodes:
            roots = [nodes[0]]

        sess.ref_map.clear()
        ref_counter = 0
        lines: list[str] = []

        def visit(node: Any, depth: int, parent_name: str) -> None:
            nonlocal ref_counter
            if len(lines) >= max_nodes:
                return
            role = ax_str(getattr(node, "role", None))
            name = ax_str(getattr(node, "name", None))
            value = ax_str(getattr(node, "value", None))
            ignored = bool(getattr(node, "ignored", False))
            backend_id = getattr(node, "backend_dom_node_id", None)

            props_str = []
            focusable = False
            for prop in (getattr(node, "properties", None) or []):
                pname = str(getattr(prop, "name", "") or "")
                pval = getattr(getattr(prop, "value", None), "value", None)
                if pname == "focusable" and pval is True:
                    focusable = True
                elif pname in ("checked", "selected", "expanded", "disabled", "required") and pval not in (None, False, "false"):
                    props_str.append(f"{pname}={pval}" if pval is not True else pname)

            is_interactive = role in INTERACTIVE_ROLES or (focusable and backend_id is not None and role not in ("RootWebArea", "generic", "none"))
            is_semantic = role in SEMANTIC_ROLES

            emit = False
            if not ignored:
                if is_interactive:
                    emit = True
                elif role == "StaticText":
                    if name and name != parent_name:
                        emit = True
                elif is_semantic and (name or value or props_str):
                    emit = True

            next_depth = depth
            if emit:
                ref_tag = ""
                if is_interactive and backend_id is not None:
                    ref_counter += 1
                    ref = f"e{ref_counter}"
                    sess.ref_map[ref] = int(backend_id)
                    ref_tag = f" [ref={ref}]"

                indent = "  " * min(depth, 10)
                parts = [f"{indent}- {role}"]
                if name:
                    short_name = name.replace("\n", " ")[:180]
                    parts.append(json.dumps(short_name))
                if ref_tag:
                    parts.append(ref_tag.strip())
                if value:
                    short_val = value.replace("\n", " ")[:120]
                    parts.append(f"value={json.dumps(short_val)}")
                if props_str:
                    parts.append(" ".join(props_str))
                lines.append(" ".join(parts))
                next_depth = depth + 1

            for cid in (getattr(node, "child_ids", None) or []):
                child = by_id.get(str(cid))
                if child is not None:
                    visit(child, next_depth, name or parent_name)

        for root in roots:
            visit(root, 0, "")

        meta = await self._page_meta(sess)
        header = [f"url: {meta['url']}", f"title: {meta['title']}"]
        if len(lines) >= max_nodes:
            lines.append(f"... (truncated at {max_nodes} nodes)")
        return "\n".join(header + lines)

    async def handle_command(self, sess: SessionState, action: dict[str, Any]) -> dict[str, Any]:
        cmd = action["cmd"]
        tab = self._tab(sess)

        if cmd == "goto":
            url = action["url"]
            if not url.startswith(("http://", "https://", "about:", "file://", "data:")):
                url = "https://" + url
            await tab.get(url)
            await tab.sleep(0.5)
            await self._capture_fallback_frame(sess, tab)
            meta = await self._page_meta(sess)
            return {"ok": True, **meta}

        if cmd == "back":
            await tab.back()
            await tab.sleep(0.3)
            await self._capture_fallback_frame(sess, tab)
            return {"ok": True, **(await self._page_meta(sess))}

        if cmd == "forward":
            await tab.forward()
            await tab.sleep(0.3)
            await self._capture_fallback_frame(sess, tab)
            return {"ok": True, **(await self._page_meta(sess))}

        if cmd == "reload":
            await tab.reload()
            await tab.sleep(0.4)
            await self._capture_fallback_frame(sess, tab)
            return {"ok": True, **(await self._page_meta(sess))}

        if cmd == "snapshot":
            max_nodes = int(action.get("maxNodes", 400))
            snap = await self._build_snapshot(sess, tab, max_nodes)
            meta = await self._page_meta(sess)
            return {"ok": True, **meta, "text": snap}

        if cmd == "click":
            if action.get("ref"):
                ref = action["ref"].removeprefix("ref/")
                if ref not in sess.ref_map:
                    raise RuntimeError(f"Unknown ref '{ref}'. Take a fresh snapshot first.")
                x, y = await self._point_for_backend_node(tab, sess.ref_map[ref])
                await self._dispatch_click(tab, x, y)
            elif action.get("selector"):
                elem = await tab.select(action["selector"], timeout=10)
                await elem.click()
            elif action.get("text"):
                elem = await tab.find(action["text"], best_match=True, timeout=10)
                await elem.click()
            elif action.get("x") is not None and action.get("y") is not None:
                await self._dispatch_click(tab, float(action["x"]), float(action["y"]))
            else:
                raise RuntimeError("click requires ref, selector, text, or x/y")
            await tab.sleep(0.3)
            await self._capture_fallback_frame(sess, tab)
            return {"ok": True, **(await self._page_meta(sess))}

        if cmd == "type":
            text = action["text"]
            if action.get("ref"):
                ref = action["ref"].removeprefix("ref/")
                if ref not in sess.ref_map:
                    raise RuntimeError(f"Unknown ref '{ref}'. Take a fresh snapshot first.")
                x, y = await self._point_for_backend_node(tab, sess.ref_map[ref])
                await self._dispatch_click(tab, x, y)
            elif action.get("selector"):
                elem = await tab.select(action["selector"], timeout=10)
                await elem.click()
            if action.get("clear"):
                await tab.send(
                    cdp.input_.dispatch_key_event(
                        type_="rawKeyDown", key="a", code="KeyA", modifiers=2, windows_virtual_key_code=65
                    )
                )
                await tab.send(
                    cdp.input_.dispatch_key_event(
                        type_="keyUp", key="a", code="KeyA", modifiers=2, windows_virtual_key_code=65
                    )
                )
                await self._dispatch_key(tab, "Backspace")
            if text:
                if action.get("instant"):
                    await tab.send(cdp.input_.insert_text(text=text))
                else:
                    await self._type_human(tab, text)
            if action.get("submit"):
                await self._dispatch_key(tab, "Enter")
            await tab.sleep(0.25)
            await self._capture_fallback_frame(sess, tab)
            return {"ok": True, **(await self._page_meta(sess))}

        if cmd == "press":
            await self._dispatch_key(tab, action["key"])
            await tab.sleep(0.2)
            await self._capture_fallback_frame(sess, tab)
            return {"ok": True, **(await self._page_meta(sess))}

        if cmd == "scroll":
            direction = action.get("direction", "down")
            amount = int(action.get("amount", 500))
            dx, dy = 0, 0
            if direction == "down":
                dy = amount
            elif direction == "up":
                dy = -amount
            elif direction == "right":
                dx = amount
            elif direction == "left":
                dx = -amount
            await tab.send(
                cdp.input_.dispatch_mouse_event(
                    type_="mouseWheel", x=640, y=360, delta_x=dx, delta_y=dy
                )
            )
            await tab.sleep(0.25)
            await self._capture_fallback_frame(sess, tab)
            return {"ok": True, **(await self._page_meta(sess))}

        if cmd == "wait":
            await tab.sleep(int(action.get("ms", 1000)) / 1000.0)
            await self._capture_fallback_frame(sess, tab)
            return {"ok": True, **(await self._page_meta(sess))}

        if cmd == "eval":
            res = await tab.evaluate(action["expression"], await_promise=True)
            out = res if isinstance(res, str) else json.dumps(res, default=str)
            meta = await self._page_meta(sess)
            return {"ok": True, **meta, "text": (out or "")[:190_000]}

        if cmd == "screenshot":
            quality = int(action.get("quality", 75))
            b64 = await tab.send(cdp.page.capture_screenshot(format_="jpeg", quality=quality))
            raw = base64.b64decode(b64)
            w, h = jpeg_dimensions(raw)
            sess.shot_counter += 1
            out_path = sess.screenshot_dir / f"shot-{sess.shot_counter}-{int(time.time())}.jpg"
            out_path.write_bytes(raw)
            os.chmod(out_path, 0o600)
            meta = await self._page_meta(sess)
            return {
                "ok": True,
                **meta,
                "screenshot": {
                    "path": str(out_path),
                    "mimeType": "image/jpeg",
                    "width": w,
                    "height": h,
                },
            }

        if cmd == "tabs":
            tabs_out = []
            for idx, t in enumerate(self._session_tabs(sess)):
                try:
                    await t.update_target()
                except Exception:
                    pass
                tabs_out.append(
                    {
                        "index": idx,
                        "active": t == tab,
                        "url": str(getattr(t.target, "url", "") or "")[:2000],
                        "title": str(getattr(t.target, "title", "") or "")[:300],
                    }
                )
            return {"ok": True, **(await self._page_meta(sess)), "tabs": tabs_out}

        if cmd == "new_tab":
            assert self.browser is not None
            url = action.get("url", "about:blank")
            new_t = await self.browser.get(url, new_tab=True)
            tid = _target_id(new_t)
            if tid not in sess.tab_ids:
                sess.tab_ids.append(tid)
            sess.active_tab = new_t
            sess.ref_map.clear()
            await new_t.sleep(0.3)
            await self._capture_fallback_frame(sess, new_t)
            return {"ok": True, **(await self._page_meta(sess))}

        if cmd == "switch_tab":
            session_tabs = self._session_tabs(sess)
            idx = int(action["index"])
            if idx < 0 or idx >= len(session_tabs):
                raise RuntimeError(f"Tab index {idx} out of range (0..{len(session_tabs) - 1})")
            sess.active_tab = session_tabs[idx]
            await sess.active_tab.bring_to_front()
            sess.ref_map.clear()
            await self._capture_fallback_frame(sess, sess.active_tab)
            return {"ok": True, **(await self._page_meta(sess))}

        raise RuntimeError(f"Unknown command: {cmd}")

    async def _read_selection_text(self, tab: zd.Tab) -> str:
        try:
            res = await tab.evaluate(
                """(() => {
                    const el = document.activeElement;
                    if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
                        const s = el.selectionStart, e = el.selectionEnd;
                        if (typeof s === 'number' && typeof e === 'number' && e > s) {
                            return el.value.slice(s, e);
                        }
                    }
                    return window.getSelection ? String(window.getSelection()) : '';
                })()""",
                await_promise=False,
            )
            return str(res or "")[:100_000]
        except Exception:
            return ""

    async def handle_human_input(self, sess: SessionState, action: dict[str, Any]) -> dict[str, Any]:
        kind = action["kind"]
        tab = self._tab(sess)
        copied_text: str | None = None

        if kind == "click":
            raw_hold = action.get("holdMs")
            await self._dispatch_click(
                tab,
                float(action["x"]),
                float(action["y"]),
                button=str(action.get("button", "left")),
                click_count=int(action.get("clickCount", 1)),
                hold_ms=float(raw_hold) if raw_hold is not None else None,
            )
        elif kind == "drag":
            btn_name = str(action.get("button", "left"))
            btn = cdp.input_.MouseButton(btn_name)
            buttons_mask = 1 if btn_name == "left" else (2 if btn_name == "right" else 4)
            fx, fy = float(action["fromX"]), float(action["fromY"])
            tx, ty = float(action["toX"]), float(action["toY"])
            steps = max(2, min(40, int(action.get("steps", 12))))
            await tab.send(cdp.input_.dispatch_mouse_event(type_="mouseMoved", x=fx, y=fy))
            await tab.send(
                cdp.input_.dispatch_mouse_event(
                    type_="mousePressed", x=fx, y=fy, button=btn, buttons=buttons_mask, click_count=1
                )
            )
            for i in range(1, steps + 1):
                t = i / steps
                cx = fx + (tx - fx) * t
                cy = fy + (ty - fy) * t
                await tab.send(
                    cdp.input_.dispatch_mouse_event(
                        type_="mouseMoved", x=cx, y=cy, button=btn, buttons=buttons_mask
                    )
                )
                await asyncio.sleep(0.015)
            await tab.send(
                cdp.input_.dispatch_mouse_event(
                    type_="mouseReleased", x=tx, y=ty, button=btn, buttons=0, click_count=1
                )
            )
        elif kind == "wheel":
            await tab.send(
                cdp.input_.dispatch_mouse_event(
                    type_="mouseWheel",
                    x=float(action["x"]),
                    y=float(action["y"]),
                    delta_x=float(action["deltaX"]),
                    delta_y=float(action["deltaY"]),
                )
            )
        elif kind == "text":
            text_val = str(action["text"])
            keystrokes = action.get("keystrokes")
            if action.get("instant"):
                await tab.send(cdp.input_.insert_text(text=text_val))
            elif isinstance(keystrokes, list) and len(keystrokes) > 0:
                for idx, ks in enumerate(keystrokes):
                    if idx > 0:
                        delay_ms = float(ks.get("delayMs", 0))
                        if delay_ms > 0:
                            await asyncio.sleep(min(0.6, delay_ms / 1000.0))
                    raw_hold = ks.get("holdMs")
                    await self._dispatch_key(
                        tab,
                        str(ks["key"]),
                        code=str(ks.get("code") or ""),
                        text=ks.get("text"),
                        modifiers=int(ks.get("modifiers") or 0),
                        hold_ms=float(raw_hold) if raw_hold is not None else None,
                    )
            else:
                await self._type_human(tab, text_val)
            if action.get("submit"):
                await self._dispatch_key(tab, "Enter")
        elif kind == "key":
            raw_hold = action.get("holdMs")
            key_str = str(action["key"])
            mods = int(action.get("modifiers") or 0)
            if (mods & 2) and not (mods & 1) and key_str.lower() in ("c", "x"):
                sel = await self._read_selection_text(tab)
                if sel:
                    copied_text = sel
            await self._dispatch_key(
                tab,
                key_str,
                code=str(action.get("code") or ""),
                text=action.get("text"),
                modifiers=mods,
                hold_ms=float(raw_hold) if raw_hold is not None else 18.0,
            )
        elif kind == "goto":
            url = str(action["url"])
            if not url.startswith(("http://", "https://", "about:", "file://", "data:")):
                url = "https://" + url
            await tab.get(url)
        elif kind == "back":
            await tab.back()
        elif kind == "forward":
            await tab.forward()
        elif kind == "reload":
            await tab.reload()
        else:
            raise RuntimeError(f"Unknown human input kind: {kind}")

        await tab.sleep(0.02 if kind == "key" else 0.1)
        await self._capture_fallback_frame(sess, tab)
        out: dict[str, Any] = {"ok": True, **(await self._page_meta(sess))}
        if copied_text:
            out["copiedText"] = copied_text
        return out


async def serve(worker: BrowserWorker) -> None:
    write_lock = asyncio.Lock()

    async def send(obj: dict[str, Any]) -> None:
        line = json.dumps(obj, separators=(",", ":")) + "\n"
        async with write_lock:
            sys.stdout.write(line)
            sys.stdout.flush()

    await worker.start()
    await send({"event": "ready"})

    loop = asyncio.get_running_loop()
    reader = asyncio.StreamReader()
    protocol = asyncio.StreamReaderProtocol(reader)
    await loop.connect_read_pipe(lambda: protocol, sys.stdin)

    async def dispatch_req(req: dict[str, Any]) -> None:
        req_id = req.get("id")
        method = req.get("method")
        params = req.get("params") or {}
        try:
            if method == "createSession":
                result = await worker.create_session(
                    str(params["sessionId"]),
                    str(params["screenshotDir"]),
                    params.get("triggers"),
                )
            elif method == "closeSession":
                await worker.close_session(str(params["sessionId"]))
                result = None
            elif method == "preview":
                result = await worker.handle_preview(str(params["sessionId"]), params)
            elif method == "command":
                sess = worker._get_session(str(params["sessionId"]))
                try:
                    result = await asyncio.wait_for(
                        worker.run_command(sess, params["action"]),
                        timeout=int(params["timeoutMs"]) / 1000,
                    )
                except TimeoutError as exc:
                    raise RuntimeError("Browser command timed out.") from exc
            elif method == "controlState":
                result = worker._get_session(str(params["sessionId"])).control_state()
            elif method == "setControlMode":
                sess = worker._get_session(str(params["sessionId"]))
                result = await worker.set_control_mode(
                    sess, params["controlMode"], params.get("expectedTriggerId"),
                )
            elif method == "humanInput":
                sess = worker._get_session(str(params["sessionId"]))
                async with sess.cmd_lock:
                    if sess.control_mode != "human":
                        raise RuntimeError("Take over before interacting with the browser.")
                    result = await worker.handle_human_input(sess, params["action"])
            elif method == "close":
                await worker.stop()
                await send({"id": req_id, "result": None})
                os._exit(0)
            else:
                raise RuntimeError(f"Unknown method: {method}")
            await send({"id": req_id, "result": result})
        except Exception as exc:
            await send({"id": req_id, "error": str(exc)})

    tasks: set[asyncio.Task[Any]] = set()
    try:
        while True:
            raw = await reader.readline()
            if not raw:
                break
            try:
                req = json.loads(raw.decode("utf-8"))
            except Exception as exc:
                log(f"invalid JSON request: {exc}")
                continue
            task = asyncio.create_task(dispatch_req(req))
            tasks.add(task)
            task.add_done_callback(tasks.discard)
    finally:
        for t in list(tasks):
            t.cancel()
        await worker.stop()


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--chrome-path", required=True)
    p.add_argument("--user-data-dir", required=True)
    p.add_argument("--ignore-gpu-blocklist", action="store_true")
    args = p.parse_args()

    worker = BrowserWorker(
        chrome_path=args.chrome_path,
        user_data_dir=args.user_data_dir,
        ignore_gpu_blocklist=args.ignore_gpu_blocklist,
    )
    asyncio.run(serve(worker))


if __name__ == "__main__":
    main()
`;
