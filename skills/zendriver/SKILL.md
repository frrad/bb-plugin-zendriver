---
name: zendriver
description: Control stealth headed Google Chrome browser sessions via Zendriver + Xvfb, with persistent profiles, accessibility snapshots, screenshots, and optional human takeover.
---

Use `bb zendriver` to browse and automate web pages in a stealth headed Google Chrome session running inside `Xvfb` on the host machine.

## Opening a session

```sh
bb zendriver open --json
bb zendriver open --url "https://example.com" --json
bb zendriver open --profile work --json
bb zendriver open --ephemeral --json
```

* By default, sessions use the persistent `default` profile so logins and cookies survive across sessions and threads. If another session is already using that profile, `open` transparently opens a new isolated Chrome window in the same browser process (sharing cookies and logins while keeping tabs, previews, and takeover separate). Use `--ephemeral` or `--profile <name>` when you want isolated cookies/storage.
* `open` returns `id` (the session UUID) and `previewDirective`, e.g. `::zendriver-preview{session="<uuid>"}`. Copy `previewDirective` into your next response **exactly once** as a standalone line (no backticks or code fence) so the user gets a passive live preview in chat with an optional **Take over** button.

## Inspect, act, verify loop

```sh
bb zendriver goto <session-id> "https://example.com"
bb zendriver snapshot <session-id>
bb zendriver click <session-id> e3
bb zendriver type <session-id> "hello@example.com" --ref e1 --clear --submit
bb zendriver press <session-id> Enter
bb zendriver scroll <session-id> --direction down --amount 600
bb zendriver screenshot <session-id> --json
```

* Prefer `snapshot` (compact accessibility tree with `e1`, `e2`, … refs) over screenshots for routine navigation and form filling. Take a fresh `snapshot` after navigation or major DOM changes before using refs.
* **Prefer realistic input modes** (especially on login, checkout, or bot-sensitive sites):
  * Prefer `click <id> <ref>` or `click <id> --x <n> --y <n>`, which dispatch real CDP mouse events with button state and human-like hold timing. Fall back to `--selector "<css>"` or `--text "<visible text>"` only when a ref isn't available (they use synthetic JS `.click()`).
  * `type` dispatches realistic keystroke-by-keystroke CDP key events with human-like timing by default. Only pass `--instant` when pasting large blocks of text or as a fallback if keystroke typing doesn't register.
  * Prefer clicking visible buttons via ref or `press <id> Enter` over JS `eval` form submission.
* `screenshot` saves a JPEG in session temporary storage on the browser host and returns `{ hostId, screenshot: { path, mimeType, width, height } }`. Use your image-reading tool on `path` when on the same host.
* Use `tabs`, `new-tab`, and `switch-tab` to manage multiple tabs.

## Human takeover

* The user's inline preview is passive by default. If you hit a login, 2FA, or manual verification step, ask the user to expand the preview card and click **Take over**.
* While **Take over** is active, CLI actions return `human_control_active` so you never fight the user's taps/clicks. Wait for the user to finish and click **Hand back to agent**, then continue.
* A configured takeover rule can switch control automatically. For `trigger_paused`, tell the user what step needs attention and run `bb zendriver wait-for-handback <session-id> --json`. Resume once it reports `"resumed": true`. Take a fresh snapshot before your next action, since the interrupted command may have run before the trigger matched. (If `open --url` lands directly on a matching page, `open` still exits `0` so you receive `id` and `previewDirective`, with `"controlMode": "human"` and `"trigger"` set in the JSON output.)
* When the user supplies rules, pass them as a JSON array to `open --triggers` for that session. A rule has a unique `id`, `action: "takeover"`, and `when` with an exact lowercase `hostname`, an optional `pathPrefix`, and a `visibleSelector`.

## Cleanup

Always close sessions when finished so its window is closed and Chrome/`Xvfb` shut down once the last session on that profile ends:

```sh
bb zendriver close <session-id>
```

## Host requirements

* Official **Google Chrome** (`google-chrome-stable` / `google-chrome` on Linux, `Google Chrome.app` on macOS) or an explicit `browserPath` plugin setting.
* **`Xvfb`** on Linux (`sudo apt install -y xvfb`).
* **Python 3** (and optionally `uv`) on the browser host; the first `open` creates a plugin-owned venv with `zendriver`.
