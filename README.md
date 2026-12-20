# bb-plugin-zendriver

Stealth headed Google Chrome browser sessions for [BB](https://getbb.app), powered by [Zendriver](https://github.com/cdpdriver/zendriver) and `Xvfb`.

## Features

- **Stealth headed Chrome (`Zendriver` + `Xvfb`):** Launches official Google Chrome over raw CDP inside a virtual X11 display (`Xvfb`) — no Playwright/WebDriver shims and no `--headless` tells.
- **Persistent profiles by default:** Logins and cookies persist across sessions and threads (`--profile <name>` for named profiles, `--ephemeral` for throwaway sessions).
- **Agent CLI (`bb zendriver`):** Compact CDP accessibility-tree snapshots with short element refs (`e1`, `e2`, …), ref/selector/text/coordinate clicking, typing, scrolling, tabs, JS evaluation, and bounded JPEG screenshots.
- **Passive live preview + optional Take over:** Inline chat preview (`::zendriver-preview{session="..."}`) stays read-only until you explicitly expand and click **Take over** — pausing agent actions and unlocking click/drag, swipe-to-scroll, 2× zoom, navigation bar, and a native phone keyboard/autofill input bar over BB's existing connection.

## Host Requirements

- Official **Google Chrome** (`google-chrome-stable` / `google-chrome` on Linux, `Google Chrome.app` on macOS), or an explicit `browserPath` in plugin settings.
- **`Xvfb`** on Linux hosts:
  ```bash
  sudo apt install -y xvfb
  ```
- **Python 3** (and optionally `uv`) on the browser host. The plugin automatically creates and manages its own pinned `zendriver` virtualenv on first open.

## Install

```bash
bb plugin install git:https://github.com/frrad/bb-plugin-zendriver.git
```

## Usage

```bash
bb zendriver open --url "https://example.com" --json
bb zendriver snapshot <session-id>
bb zendriver click <session-id> e3
bb zendriver type <session-id> "hello" --ref e1 --submit
bb zendriver screenshot <session-id> --json
bb zendriver close <session-id>
```

See [skills/zendriver/SKILL.md](./skills/zendriver/SKILL.md) for the full agent workflow.
