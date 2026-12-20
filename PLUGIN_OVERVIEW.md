Stealth headed Google Chrome sessions for BB agents, powered by **Zendriver** and **Xvfb**, with persistent profiles, compact accessibility snapshots, and an optional mobile-friendly **Take over** fallback.

## What you get

- **Stealth headed Chrome via Zendriver + Xvfb:** Drives official Google Chrome over raw CDP without Playwright/WebDriver shims or `--headless` tells.
- **Persistent profiles by default:** Log in once and keep cookies/sessions across threads (`--profile <name>` for multiple profiles, `--ephemeral` for throwaway sessions).
- **Token-efficient agent CLI (`bb zendriver`):** Accessibility tree snapshots with short element refs (`e1`, `e2`, …), smart text/CSS/ref clicking, typing, tabs, JS evaluation, and bounded JPEG screenshots.
- **Passive live preview + optional Take over:** Inline chat preview (`::zendriver-preview{session="..."}`) stays read-only until you explicitly expand and tap **Take over** — unlocking tap-to-click, swipe-to-scroll, 2× zoom, a URL bar, and a native phone keyboard/autofill input bar over BB's existing connection.

## Requirements

- Official **Google Chrome** on the browser host (or `browserPath` configured in plugin settings).
- **`Xvfb`** on Linux hosts (`sudo apt install -y xvfb`).
- **Python 3** (and optionally `uv`) on the browser host; the plugin bootstraps its own `zendriver` virtualenv automatically on first run.
