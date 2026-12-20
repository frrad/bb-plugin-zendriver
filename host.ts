import { experimental_defineHostEntry } from "@get-bb/plugin-sdk";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
import { hostContract } from "./src/contract.js";
import { WORKER_PY, WORKER_VERSION } from "./src/worker-source.js";

const execFileAsync = promisify(execFile);
const ZENDRIVER_VERSION = "0.20.1";
const ZENDRIVER_PIN = `zendriver==${ZENDRIVER_VERSION}`;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface ActiveSession {
  sessionId: string;
  profile: string;
  ephemeral: boolean;
  ephemeralDir: string | null;
  screenshotDir: string;
  xvfb: ChildProcess | null;
  worker: ChildProcess;
  nextReqId: number;
  pending: Map<number, PendingRequest>;
  closed: boolean;
}

const sessions = new Map<string, ActiveSession>();
const profileLocks = new Map<string, string>(); // profileName -> sessionId
let retainLease: { dispose: () => void } | null = null;
let prepareInFlight: Promise<{
  ready: true;
  pythonPath: string;
  chromePath: string;
  xvfbPath: string | null;
}> | null = null;

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    await access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function whichCmd(name: string): Promise<string | null> {
  try {
    const cmd = process.platform === "win32" ? "where" : "which";
    const { stdout } = await execFileAsync(cmd, [name], { timeout: 5000 });
    const first = stdout.trim().split(/\r?\n/)[0]?.trim();
    return first && (await isExecutable(first)) ? first : null;
  } catch {
    return null;
  }
}

async function findGoogleChrome(overridePath?: string): Promise<string> {
  if (overridePath && overridePath.trim() !== "") {
    const candidate = overridePath.trim();
    if (await isExecutable(candidate)) return candidate;
    throw new Error(
      `Configured browserPath '${candidate}' does not exist or is not executable.`,
    );
  }

  const candidates: string[] = [];
  if (process.platform === "linux") {
    candidates.push(
      "/usr/bin/google-chrome-stable",
      "/usr/bin/google-chrome",
      "/opt/google/chrome/chrome",
    );
    for (const cmd of ["google-chrome-stable", "google-chrome"]) {
      const found = await whichCmd(cmd);
      if (found) candidates.unshift(found);
    }
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      path.join(
        process.env.HOME ?? "",
        "Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      ),
    );
  } else if (process.platform === "win32") {
    candidates.push(
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    );
  }

  for (const candidate of candidates) {
    if (candidate && (await isExecutable(candidate))) return candidate;
  }

  const hint =
    process.platform === "linux"
      ? "Install official Google Chrome (e.g. download google-chrome-stable_current_amd64.deb and run `sudo apt install -y ./google-chrome-stable_current_amd64.deb`), or set browserPath in plugin settings."
      : "Install Google Chrome or set browserPath in plugin settings.";
  throw new Error(`Google Chrome not found on this host. ${hint}`);
}

async function findXvfb(): Promise<string | null> {
  if (process.platform !== "linux") return null;
  for (const candidate of ["/usr/bin/Xvfb", await whichCmd("Xvfb")]) {
    if (candidate && (await isExecutable(candidate))) return candidate;
  }
  return null;
}

async function ensurePythonRuntime(dataDir: string): Promise<{
  pythonPath: string;
  workerPath: string;
}> {
  const runtimeDir = path.join(dataDir, "runtime");
  const venvDir = path.join(runtimeDir, "venv");
  const venvPython =
    process.platform === "win32"
      ? path.join(venvDir, "Scripts", "python.exe")
      : path.join(venvDir, "bin", "python");
  const workerPath = path.join(runtimeDir, `worker-${WORKER_VERSION}.py`);

  await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  await writeFile(workerPath, WORKER_PY, { mode: 0o700 });

  // Fast path: venv already exists and has the pinned zendriver version installed
  if (await isExecutable(venvPython)) {
    try {
      await execFileAsync(
        venvPython,
        [
          "-c",
          `import importlib.metadata; assert importlib.metadata.version("zendriver") == ${JSON.stringify(ZENDRIVER_VERSION)}`,
        ],
        { timeout: 10_000 },
      );
      return { pythonPath: venvPython, workerPath };
    } catch {
      // Fall through to install/upgrade zendriver into venv
    }
  }

  const uvPath =
    (await whichCmd("uv")) ??
    path.join(process.env.HOME ?? "", ".local", "bin", "uv");
  const hasUv = await isExecutable(uvPath);

  if (hasUv) {
    if (!(await isExecutable(venvPython))) {
      await execFileAsync(uvPath, ["venv", venvDir], { timeout: 60_000 });
    }
    await execFileAsync(
      uvPath,
      ["pip", "install", "--python", venvPython, ZENDRIVER_PIN],
      { timeout: 180_000 },
    );
  } else {
    const sysPython =
      (await whichCmd("python3")) ?? (await whichCmd("python"));
    if (!sysPython) {
      throw new Error(
        "Python 3 is required on the browser host. Install python3 (and optionally uv) first.",
      );
    }
    if (!(await isExecutable(venvPython))) {
      await execFileAsync(sysPython, ["-m", "venv", venvDir], {
        timeout: 60_000,
      });
    }
    await execFileAsync(
      venvPython,
      ["-m", "pip", "install", "--quiet", ZENDRIVER_PIN],
      { timeout: 180_000 },
    );
  }

  return { pythonPath: venvPython, workerPath };
}

async function startXvfb(
  xvfbPath: string,
): Promise<{ proc: ChildProcess; display: string }> {
  for (let displayNum = 99; displayNum < 250; displayNum++) {
    const lockFile = `/tmp/.X${displayNum}-lock`;
    const socketFile = `/tmp/.X11-unix/X${displayNum}`;
    try {
      await access(lockFile, fsConstants.F_OK);
      continue; // already in use
    } catch {
      // free
    }

    const display = `:${displayNum}`;
    const proc = spawn(
      xvfbPath,
      [
        display,
        "-screen",
        "0",
        "1920x1080x24",
        "+extension",
        "GLX",
        "+render",
        "-noreset",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );

    let exited = false;
    let stderrBuf = "";
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8").slice(0, 500);
    });
    proc.once("exit", () => {
      exited = true;
    });

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (exited) break;
      try {
        await access(socketFile, fsConstants.F_OK);
        return { proc, display };
      } catch {
        await new Promise((r) => setTimeout(r, 50));
      }
    }

    if (!exited) proc.kill("SIGKILL");
    if (stderrBuf.includes("Server is already active")) continue;
  }
  throw new Error("Could not allocate a free Xvfb display (:99..:249).");
}

function sendWorkerRpc(
  session: ActiveSession,
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
): Promise<unknown> {
  if (session.closed) {
    return Promise.reject(new Error("Browser session is closed"));
  }
  const id = ++session.nextReqId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      session.pending.delete(id);
      reject(new Error(`Browser worker timed out on '${method}' after ${timeoutMs}ms`));
    }, timeoutMs);

    session.pending.set(id, { resolve, reject, timer });
    const payload = JSON.stringify({ id, method, params }) + "\n";
    session.worker.stdin?.write(payload, (err) => {
      if (err) {
        clearTimeout(timer);
        session.pending.delete(id);
        reject(new Error(`Failed to write to browser worker: ${err.message}`));
      }
    });
  });
}

async function teardownSession(sessionId: string): Promise<void> {
  const session = sessions.get(sessionId);
  if (!session) return;
  session.closed = true;
  sessions.delete(sessionId);
  if (!session.ephemeral && profileLocks.get(session.profile) === sessionId) {
    profileLocks.delete(session.profile);
  }

  for (const [, req] of session.pending) {
    clearTimeout(req.timer);
    req.reject(new Error("Browser session closed"));
  }
  session.pending.clear();

  try {
    session.worker.stdin?.write(
      JSON.stringify({ id: ++session.nextReqId, method: "close", params: {} }) + "\n",
    );
  } catch {
    // ignore
  }

  await new Promise<void>((resolve) => {
    const killTimer = setTimeout(() => {
      try {
        session.worker.kill("SIGKILL");
      } catch {
        // ignore
      }
      resolve();
    }, 1500);
    session.worker.once("exit", () => {
      clearTimeout(killTimer);
      resolve();
    });
    try {
      session.worker.kill("SIGTERM");
    } catch {
      clearTimeout(killTimer);
      resolve();
    }
  });

  if (session.xvfb) {
    try {
      session.xvfb.kill("SIGTERM");
    } catch {
      // ignore
    }
  }

  if (session.ephemeralDir) {
    await rm(session.ephemeralDir, { recursive: true, force: true }).catch(() => {});
  }
  await rm(session.screenshotDir, { recursive: true, force: true }).catch(() => {});

  if (sessions.size === 0 && retainLease) {
    retainLease.dispose();
    retainLease = null;
  }
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    async prepare({ browserPath }, context) {
      if (!prepareInFlight) {
        prepareInFlight = (async () => {
          const chromePath = await findGoogleChrome(browserPath);
          const xvfbPath = await findXvfb();
          const { pythonPath } = await ensurePythonRuntime(
            context.experimental_paths.dataDir,
          );
          return { ready: true as const, pythonPath, chromePath, xvfbPath };
        })().finally(() => {
          prepareInFlight = null;
        });
      }
      return await prepareInFlight;
    },

    async open(
      { sessionId, profile, ephemeral, browserPath, useXvfb, ignoreGpuBlocklist },
      context,
    ) {
      if (sessions.has(sessionId)) {
        throw new Error(`Session ${sessionId} is already open on this host.`);
      }
      if (!ephemeral && profileLocks.has(profile)) {
        const holder = profileLocks.get(profile);
        throw new Error(
          `Persistent profile '${profile}' is already in use by session ${holder}. Close that session first, or open with --ephemeral or another --profile name.`,
        );
      }

      const chromePath = await findGoogleChrome(browserPath);
      const { pythonPath, workerPath } = await ensurePythonRuntime(
        context.experimental_paths.dataDir,
      );

      let xvfbProc: ChildProcess | null = null;
      let displayEnv = process.env.DISPLAY;

      if (process.platform === "linux" && useXvfb) {
        const xvfbPath = await findXvfb();
        if (!xvfbPath) {
          throw new Error(
            "Xvfb is required for headed Chrome on Linux. Install it with: sudo apt install -y xvfb",
          );
        }
        const started = await startXvfb(xvfbPath);
        xvfbProc = started.proc;
        displayEnv = started.display;
      }

      const ephemeralDir = ephemeral
        ? path.join(context.experimental_paths.tempDir, `ephemeral-${sessionId}`)
        : null;
      const userDataDir = ephemeralDir
        ? ephemeralDir
        : path.join(context.experimental_paths.dataDir, "profiles", profile);
      const screenshotDir = path.join(
        context.experimental_paths.tempDir,
        `shots-${sessionId}`,
      );

      await mkdir(userDataDir, { recursive: true, mode: 0o700 });
      await mkdir(screenshotDir, { recursive: true, mode: 0o700 });

      const workerArgs = [
        workerPath,
        "--chrome-path",
        chromePath,
        "--user-data-dir",
        userDataDir,
        "--screenshot-dir",
        screenshotDir,
      ];
      if (ignoreGpuBlocklist) {
        workerArgs.push("--ignore-gpu-blocklist");
      }

      const env: NodeJS.ProcessEnv = { ...process.env };
      if (displayEnv) env.DISPLAY = displayEnv;

      const worker = spawn(pythonPath, workerArgs, {
        stdio: ["pipe", "pipe", "pipe"],
        env,
      });

      const session: ActiveSession = {
        sessionId,
        profile,
        ephemeral,
        ephemeralDir,
        screenshotDir,
        xvfb: xvfbProc,
        worker,
        nextReqId: 0,
        pending: new Map(),
        closed: false,
      };

      if (!ephemeral) profileLocks.set(profile, sessionId);
      sessions.set(sessionId, session);
      if (!retainLease) {
        retainLease = context.experimental_retainWorker();
      }

      let stderrTail = "";
      worker.stderr?.on("data", (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
      });

      const readyPromise = new Promise<{ url: string; title: string }>(
        (resolve, reject) => {
          const timer = setTimeout(() => {
            reject(
              new Error(
                `Timed out starting Zendriver Chrome session. ${stderrTail}`.trim(),
              ),
            );
          }, 25_000);

          const rl = readline.createInterface({ input: worker.stdout! });
          rl.on("line", (line) => {
            if (!line.trim()) return;
            let msg: Record<string, unknown>;
            try {
              msg = JSON.parse(line) as Record<string, unknown>;
            } catch {
              return;
            }
            if (msg.event === "ready") {
              clearTimeout(timer);
              resolve({
                url: String(msg.url ?? "about:blank"),
                title: String(msg.title ?? ""),
              });
              return;
            }
            const id = typeof msg.id === "number" ? msg.id : null;
            if (id === null) return;
            const req = session.pending.get(id);
            if (!req) return;
            session.pending.delete(id);
            clearTimeout(req.timer);
            if (typeof msg.error === "string") {
              req.reject(new Error(msg.error));
            } else {
              req.resolve(msg.result);
            }
          });

          worker.once("exit", (code, sig) => {
            clearTimeout(timer);
            const reason = `Zendriver worker exited (code=${code}, signal=${sig}). ${stderrTail}`.trim();
            reject(new Error(reason));
            if (!session.closed) {
              void teardownSession(sessionId);
            }
          });
        },
      );

      try {
        return await readyPromise;
      } catch (err) {
        await teardownSession(sessionId);
        throw err;
      }
    },

    async command({ sessionId, action, timeoutMs }) {
      const session = sessions.get(sessionId);
      if (!session) {
        throw new Error("Session is not running on this host; open a new session.");
      }
      const res = await sendWorkerRpc(session, "command", action, timeoutMs);
      return res as {
        ok: boolean;
        url: string;
        title: string;
        text?: string;
        screenshot?: {
          path: string;
          mimeType: "image/jpeg";
          width: number;
          height: number;
        };
        tabs?: { index: number; active: boolean; url: string; title: string }[];
      };
    },

    async humanInput({ sessionId, action }) {
      const session = sessions.get(sessionId);
      if (!session) {
        throw new Error("Session is not running on this host.");
      }
      const res = await sendWorkerRpc(session, "humanInput", action, 45_000);
      return res as { ok: boolean; url: string; title: string; copiedText?: string };
    },

    async preview({ sessionId, afterSequence, waitMs, size }) {
      const session = sessions.get(sessionId);
      if (!session) {
        return { frame: null };
      }
      const res = await sendWorkerRpc(
        session,
        "preview",
        { afterSequence, waitMs, size },
        waitMs + 5000,
      );
      return res as {
        frame: {
          sequence: number;
          mimeType: "image/jpeg";
          data: string;
          width: number;
          height: number;
          url: string;
          title: string;
        } | null;
      };
    },

    async close({ sessionId }) {
      await teardownSession(sessionId);
      return null;
    },
  },

  async dispose() {
    await Promise.allSettled([...sessions.keys()].map((id) => teardownSession(id)));
  },
});
