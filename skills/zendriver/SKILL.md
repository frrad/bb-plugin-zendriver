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

* By default, sessions use the persistent `default` profile so logins and cookies survive across sessions and threads. Only one active session may hold a given persistent profile at a time; use `--ephemeral` or `--profile <name>` when you need a second concurrent session.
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

## Anti-bot challenges

Some sites (Chewy/Kasada, Cloudflare, HUMAN/PerimeterX, DataDome, Akamai, CAPTCHAs) greet automation with an interstitial instead of the page. `goto`, `reload`, `snapshot`, and `open --url` report this as a `challenge` field (`{"vendor": "kasada", "status": 429}`) and print a `[anti-bot challenge] ...` banner with vendor-specific guidance; `--json` output includes the same `challenge` object.

* A `challenge` with an empty snapshot/screenshot means **the page did not load**. Do not report it as a blank page or keep reloading; the banner tells you whether waiting, a human (**Take over**), another profile, or another machine (`--machine <name>`) is the way forward.
* Auto-resolving checks (e.g. Cloudflare's JS challenge) are given a few seconds to clear before the result is returned, so a clean `goto` result means no challenge is pending.
* Server-side blocks keyed to the browser host's IP or platform (for example Chewy's Kasada block on a Linux/Xvfb host) cannot be solved from inside that session; open the session on a different machine or ask the user to browse it locally.

## Human takeover

* The user's inline preview is passive by default. If you hit a login, 2FA, or manual verification step, ask the user to expand the preview card and click **Take over**.
* While **Take over** is active, CLI actions return `human_control_active` so you never fight the user's taps/clicks. Wait for the user to finish and click **Hand back to agent**, then continue.

## Cleanup

Always close sessions when finished so Chrome, `Xvfb`, and the profile lock are released:

```sh
bb zendriver close <session-id>
```

## Host requirements

* Official **Google Chrome** (`google-chrome-stable` / `google-chrome` on Linux, `Google Chrome.app` on macOS) or an explicit `browserPath` plugin setting.
* **`Xvfb`** on Linux (`sudo apt install -y xvfb`).
* **Python 3** (and optionally `uv`) on the browser host; the first `open` creates a plugin-owned venv with `zendriver`.
