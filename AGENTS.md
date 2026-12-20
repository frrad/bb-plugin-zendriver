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
npm run build
```

Validate the embedded Python worker (`py_compile` + `ty`):

```bash
node -e '
  const fs = require("node:fs");
  const ts = fs.readFileSync("src/worker-source.ts", "utf8");
  const m = ts.match(/export const WORKER_PY = String\.raw`([\s\S]*)`;/);
  if (!m) throw new Error("Failed to extract WORKER_PY");
  fs.writeFileSync("/tmp/zendriver_worker_check.py", m[1]);
'
python3 -m py_compile /tmp/zendriver_worker_check.py
uvx ty check --python ~/.bb-machines/*/plugins/zendriver/host-data/runtime/venv/bin/python /tmp/zendriver_worker_check.py
rm -f /tmp/zendriver_worker_check.py
```

Note: Because `WORKER_PY` is inside a JS `` String.raw`...` `` template literal, never put a literal backtick character inside the Python source (use `chr(96)` instead).

## Live end-to-end testing in BB

> **Important:** Do **not** run `bb plugin remove zendriver` to switch install sources — removing a plugin deletes its `host-data/profiles/` directory (including saved Chrome logins and cookies).

### Workflow using a `dev` branch (git-installed plugin)

1. Create or update a `dev` branch with your changes and push it:
   ```bash
   git checkout -B dev
   git push -u origin dev
   ```
2. Point BB at the branch (or update in place if already tracking `main`/`dev`):
   ```bash
   # If switching from main/HEAD to dev (or back to main):
   bb plugin update zendriver --range dev --yes
   # If already on the target branch:
   bb plugin update zendriver --yes
   ```
   *(If BB refuses a non-semver `--range`, merge to `main` or test on a local-path install in a separate BB instance where `bb plugin dev .` hot-reloads on save.)*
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
