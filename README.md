# bb-plugin-zendriver

Stealth headed Google Chrome browser sessions for [BB](https://getbb.app), powered by [Zendriver](https://github.com/cdpdriver/zendriver) and `Xvfb`.

## Features

- **Stealth headed Chrome (`Zendriver` + `Xvfb`):** Launches official Google Chrome over raw CDP inside a virtual X11 display (`Xvfb`) — no Playwright/WebDriver shims and no `--headless` tells.
- **Persistent profiles by default:** Logins and cookies persist across sessions and threads (`--profile <name>` for named profiles, `--ephemeral` for throwaway sessions).
- **Agent CLI (`bb zendriver`):** Compact CDP accessibility-tree snapshots with short element refs (`e1`, `e2`, …), ref/selector/text/coordinate clicking, typing, scrolling, tabs, JS evaluation, and bounded JPEG screenshots.
- **Passive live preview + optional Take over:** Inline chat preview (`::zendriver-preview{session="..."}`) stays read-only until you explicitly expand and click **Take over** — pausing agent actions and unlocking click/drag, swipe-to-scroll, 2× zoom, navigation bar, and a native phone keyboard/autofill input bar over BB's existing connection.

## Host Requirements

- Official **Google Chrome** (`google-chrome-stable` / `google-chrome` on Linux, `Google Chrome.app` on macOS), or an explicit `browserPath` in plugin settings.
- **`Xvfb`** on Linux hosts by default:
  ```bash
  sudo apt install -y xvfb
  ```
  To use an existing X11 display, set the plugin's `useXvfb` option to `false`. The BB host daemon must have `DISPLAY` set and be able to access that display.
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

### Takeover triggers

Configure a JSON array in the plugin's **Takeover triggers (JSON array)** setting to use those rules for new sessions. Pass `--triggers` with a JSON array to replace the defaults for a single session.

```bash
bb zendriver open --url "https://example.com/login" --triggers '[
  {
    "id": "sign-in-verification",
    "when": {
      "hostname": "example.com",
      "pathPrefix": "/login",
      "visibleSelector": "#verification-dialog"
    },
    "action": "takeover"
  }
]' --json
```

The first rule that matches the active tab wins. Use an exact lowercase hostname, an optional URL path prefix, and a CSS selector for a visible element in the top-level document. For a prompt inside an iframe, you can match the iframe element itself. Replace the example rule with selectors from your own workflow.

When a rule matches, Zendriver pauses agent commands and opens the Take over overlay once the inline preview is visible. Complete the step and click **Hand back to agent**. If a rule still matches, the overlay tells you which one. You can close and reopen the overlay while the agent is paused. Use `bb zendriver wait-for-handback <session-id> --json` to check whether the agent can resume.

See [skills/zendriver/SKILL.md](./skills/zendriver/SKILL.md) for the full agent workflow.
