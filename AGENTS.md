# AGENTS.md — bb-plugin-zendriver

Development, verification, and live end-to-end testing workflow for this BB plugin.

## Architecture quick reference

- `src/contract.ts` — Shared Zod schemas and RPC contracts (`hostContract`, `appRpcContract`, `humanInputActionSchema`, `agentCommandSchema`).
- `server.ts` — BB server plugin entry: CLI (`bb zendriver`), session lifecycle, and frontend RPC handlers.
- `host.ts` — Host daemon entry: manages `Xvfb`, Python venv (`zendriver==0.20.1`), and spawns the embedded Python worker.
- `src/worker-source.ts` — Embedded Python worker (`WORKER_PY`) written to `host-data/runtime/worker-<WORKER_VERSION>.py`. **Bump `WORKER_VERSION`** whenever changing `WORKER_PY` so hosts write out the updated script.
- `app.tsx` — Frontend React components: passive inline preview (`::zendriver-preview{session="..."}`) and expanded Take over overlay (mouse/touch/keyboard forwarding).
- `skills/zendriver/SKILL.md` — Agent skill instructions bundled with the plugin.

## Local checks (match CI)

Before committing or pushing, run the same checks as `.github/workflows/ci.yml`:

```bash
npm run typecheck
npm run lint
npm test
npm run build
npx --no-install bb plugin publish --check
```

Validate the embedded Python worker (`py_compile` + `ruff` + `ty`):

```bash
node -e '
  const fs = require("node:fs");
  const ts = fs.readFileSync("src/worker-source.ts", "utf8");
  const m = ts.match(/export const WORKER_PY = String\.raw`([\s\S]*)`;/);
  if (!m) throw new Error("Failed to extract WORKER_PY");
  fs.writeFileSync("/tmp/zendriver_worker_check.py", m[1]);
'
python3 -m py_compile /tmp/zendriver_worker_check.py
uvx ruff check --isolated --select E,F,B,UP --ignore E501 /tmp/zendriver_worker_check.py tests/test_worker.py
uvx ty check --python ~/.bb-machines/*/plugins/zendriver/host-data/runtime/venv/bin/python /tmp/zendriver_worker_check.py
rm -f /tmp/zendriver_worker_check.py
```

Note: Because `WORKER_PY` is inside a JS `` String.raw`...` `` template literal, never put a literal backtick character inside the Python source (use `chr(96)` instead).

## Live end-to-end testing in BB

> **Important:** Do **not** run `bb plugin remove zendriver` to switch install sources — removing a plugin deletes its `host-data/profiles/` directory (including saved Chrome logins and cookies).

### Workflow using a `dev` branch (or local path)

Because `bb plugin update --range` only accepts semver ranges (not branch names), switching a git-installed plugin from `@HEAD` (`main`) to `@dev` or a local checkout requires a reinstall. Back up `profiles/` first so logins/cookies are preserved:

```bash
# 1. Push your dev branch
git checkout -B dev
git push -u origin dev

# 2. Back up persistent Chrome profiles, switch install source, and restore
PROFILES_DIR="$(echo ~/.bb-machines/*/plugins/zendriver/host-data/profiles)"
cp -a "$PROFILES_DIR" /tmp/zendriver-profiles-backup
bb plugin remove zendriver
bb plugin install git:https://github.com/frrad/bb-plugin-zendriver.git@dev --yes
# (Or for instant local rebuilds with `bb plugin dev .`: bb plugin install /home/frederick/bb-plugin-zendriver --yes)
mkdir -p "$(dirname "$PROFILES_DIR")"
cp -a /tmp/zendriver-profiles-backup "$PROFILES_DIR"
rm -rf /tmp/zendriver-profiles-backup
```

Once installed on `@dev` (or `@main`), subsequent pushes update in place with `bb plugin update zendriver --yes` without touching `profiles/`.
3. Open a live session in a BB thread and emit the returned `previewDirective` on its own line:
   ```bash
   bb zendriver open --ephemeral --url "https://example.com" --json
   ```
   Use `--ephemeral` for disposable test sessions so you don't pollute the persistent `default` profile.
4. Exercise both sides:
   - **Human Take over:** Expand the preview card, click **Take over**, click an input to focus the viewport, type directly on a desktop keyboard, paste with `Cmd/Ctrl+V`, test click hold timing, then click **Hand back to agent**.
   - **Agent CLI:** Run `snapshot`, ref-based `click <id> e1`, keystroke `type <id> "..." --ref e2`, `type ... --instant`, `press <id> Enter`, and `screenshot <id> --json`.
5. Always close the test session when finished:
   ```bash
   bb zendriver close <session-id>
   ```

## Releasing & BB Marketplace

This plugin is listed on the BB Marketplace (`github:frrad/bb-plugin-zendriver`, topic `bb-plugin`).

- To ship a new release, bump `version` in `package.json` (and `package-lock.json`), run `bb plugin publish --check`, and merge to `main`.
- After the `check` job passes on `main`, the `auto-tag` job in `.github/workflows/ci.yml` automatically creates tag `v<version>` and a GitHub Release if that tag does not already exist.
- The BB Marketplace crawler picks up new `vX.Y.Z` tags within ~30 minutes; verify at `https://getbb.app/marketplace/index/v1/report.json`.
