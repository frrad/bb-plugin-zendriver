import { experimental_defineHostEntry } from "@get-bb/plugin-sdk";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
import { hostContract, type ActionResult, type ControlState } from "./src/contract.js";
import { WORKER_PY, WORKER_VERSION } from "./src/worker-source.js";

const execFileAsync = promisify(execFile);
const ZENDRIVER_VERSION = "0.20.1";
const ZENDRIVER_PIN = `zendriver==${ZENDRIVER_VERSION}`;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface SessionHandle {
  sessionId: string;
  screenshotDir: string;
}

interface ProfileRuntime {
  key: string;
  profile: string;
  ephemeral: boolean;
  ephemeralDir: string | null;
  xvfb: ChildProcess | null;
  worker: ChildProcess;
  nextReqId: number;
  pending: Map<number, PendingRequest>;
  sessions: Map<string, SessionHandle>;
  closed: boolean;
}

const runtimes = new Map<string, ProfileRuntime>(); // runtimeKey -> ProfileRuntime
const runtimeStartPromises = new Map<string, Promise<ProfileRuntime>>();
const runtimeTeardownPromises = new Map<string, Promise<void>>();
const sessionToRuntime = new Map<string, ProfileRuntime>(); // sessionId -> ProfileRuntime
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
  runtime: ProfileRuntime,
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
): Promise<unknown> {
  if (runtime.closed) {
    return Promise.reject(new Error("Browser runtime is closed"));
  }
  const id = ++runtime.nextReqId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      runtime.pending.delete(id);
      reject(new Error(`Browser worker timed out on '${method}' after ${timeoutMs}ms`));
    }, timeoutMs);

    runtime.pending.set(id, { resolve, reject, timer });
    const payload = JSON.stringify({ id, method, params }) + "\n";
    runtime.worker.stdin?.write(payload, (err) => {
      if (err) {
        clearTimeout(timer);
        runtime.pending.delete(id);
        reject(new Error(`Failed to write to browser worker: ${err.message}`));
      }
    });
  });
}

function teardownRuntime(runtime: ProfileRuntime): Promise<void> {
  if (runtime.closed) {
    return runtimeTeardownPromises.get(runtime.key) ?? Promise.resolve();
  }
  runtime.closed = true;
  if (runtimes.get(runtime.key) === runtime) {
    runtimes.delete(runtime.key);
  }

  const sessionHandles = [...runtime.sessions.values()];
  runtime.sessions.clear();
  for (const h of sessionHandles) {
    if (sessionToRuntime.get(h.sessionId) === runtime) {
      sessionToRuntime.delete(h.sessionId);
    }
  }

  for (const [, req] of runtime.pending) {
    clearTimeout(req.timer);
    req.reject(new Error("Browser session closed"));
  }
  runtime.pending.clear();

  const p = (async () => {
    try {
      runtime.worker.stdin?.write(
        JSON.stringify({ id: ++runtime.nextReqId, method: "close", params: {} }) + "\n",
      );
    } catch {
      // ignore
    }

    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          runtime.worker.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, 1500);
      runtime.worker.once("exit", () => {
        clearTimeout(killTimer);
        resolve();
      });
      try {
        runtime.worker.kill("SIGTERM");
      } catch {
        clearTimeout(killTimer);
        resolve();
      }
    });

    if (runtime.xvfb) {
      try {
        runtime.xvfb.kill("SIGTERM");
      } catch {
        // ignore
      }
    }

    if (runtime.ephemeralDir) {
      await rm(runtime.ephemeralDir, { recursive: true, force: true }).catch(() => {});
    }
    await Promise.allSettled(
      sessionHandles.map((h) => rm(h.screenshotDir, { recursive: true, force: true })),
    );

    if (runtimes.size === 0 && runtimeStartPromises.size === 0 && retainLease) {
      retainLease.dispose();
      retainLease = null;
    }
  })().finally(() => {
    if (runtimeTeardownPromises.get(runtime.key) === p) {
      runtimeTeardownPromises.delete(runtime.key);
    }
  });

  runtimeTeardownPromises.set(runtime.key, p);
  return p;
}

async function teardownSession(sessionId: string): Promise<void> {
  const runtime = sessionToRuntime.get(sessionId);
  if (!runtime) return;
  sessionToRuntime.delete(sessionId);
  const handle = runtime.sessions.get(sessionId);
  runtime.sessions.delete(sessionId);

  if (runtime.sessions.size === 0) {
    await teardownRuntime(runtime);
    if (handle) {
      await rm(handle.screenshotDir, { recursive: true, force: true }).catch(() => {});
    }
    return;
  }

  await sendWorkerRpc(runtime, "closeSession", { sessionId }, 10_000).catch(() => {});
  if (handle) {
    await rm(handle.screenshotDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function ensureProfileRuntime(opts: {
  runtimeKey: string;
  sessionId: string;
  profile: string;
  ephemeral: boolean;
  browserPath?: string;
  useXvfb: boolean;
  ignoreGpuBlocklist: boolean;
  dataDir: string;
  tempDir: string;
  retainWorker: () => { dispose: () => void };
}): Promise<ProfileRuntime> {
  const existing = runtimes.get(opts.runtimeKey);
  if (existing && !existing.closed) {
    return existing;
  }

  const inFlight = runtimeStartPromises.get(opts.runtimeKey);
  if (inFlight) {
    return await inFlight;
  }

  const startPromise = (async () => {
    const pendingTeardown = runtimeTeardownPromises.get(opts.runtimeKey);
    if (pendingTeardown) {
      await pendingTeardown;
    }

    let displayEnv = process.env.DISPLAY;
    if (process.platform === "linux" && !opts.useXvfb && !displayEnv) {
      throw new Error(
        "Set DISPLAY in the BB host daemon environment or enable useXvfb in plugin settings.",
      );
    }

    const chromePath = await findGoogleChrome(opts.browserPath);
    const { pythonPath, workerPath } = await ensurePythonRuntime(opts.dataDir);

    let xvfbProc: ChildProcess | null = null;

    if (process.platform === "linux" && opts.useXvfb) {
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

    const ephemeralDir = opts.ephemeral
      ? path.join(opts.tempDir, `ephemeral-${opts.sessionId}`)
      : null;
    const userDataDir = ephemeralDir
      ? ephemeralDir
      : path.join(opts.dataDir, "profiles", opts.profile);

    await mkdir(userDataDir, { recursive: true, mode: 0o700 });

    const workerArgs = [
      workerPath,
      "--chrome-path",
      chromePath,
      "--user-data-dir",
      userDataDir,
    ];
    if (opts.ignoreGpuBlocklist) {
      workerArgs.push("--ignore-gpu-blocklist");
    }

    const env: NodeJS.ProcessEnv = { ...process.env };
    if (displayEnv) env.DISPLAY = displayEnv;

    const worker = spawn(pythonPath, workerArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      env,
    });

    const runtime: ProfileRuntime = {
      key: opts.runtimeKey,
      profile: opts.profile,
      ephemeral: opts.ephemeral,
      ephemeralDir,
      xvfb: xvfbProc,
      worker,
      nextReqId: 0,
      pending: new Map(),
      sessions: new Map(),
      closed: false,
    };

    runtimes.set(opts.runtimeKey, runtime);
    if (!retainLease) {
      retainLease = opts.retainWorker();
    }

    let stderrTail = "";
    worker.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
    });

    const readyPromise = new Promise<void>((resolve, reject) => {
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
          resolve();
          return;
        }
        const id = typeof msg.id === "number" ? msg.id : null;
        if (id === null) return;
        const req = runtime.pending.get(id);
        if (!req) return;
        runtime.pending.delete(id);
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
        if (!runtime.closed) {
          void teardownRuntime(runtime);
        }
      });
    });

    try {
      await readyPromise;
      return runtime;
    } catch (err) {
      await teardownRuntime(runtime);
      throw err;
    }
  })().finally(() => {
    if (runtimeStartPromises.get(opts.runtimeKey) === startPromise) {
      runtimeStartPromises.delete(opts.runtimeKey);
    }
  });

  runtimeStartPromises.set(opts.runtimeKey, startPromise);
  return await startPromise;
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
      { sessionId, profile, ephemeral, browserPath, useXvfb, ignoreGpuBlocklist, triggers },
      context,
    ) {
      if (sessionToRuntime.has(sessionId)) {
        throw new Error(`Session ${sessionId} is already open on this host.`);
      }

      const runtimeKey = ephemeral ? `ephemeral:${sessionId}` : `profile:${profile}`;
      const runtime = await ensureProfileRuntime({
        runtimeKey,
        sessionId,
        profile,
        ephemeral,
        browserPath,
        useXvfb,
        ignoreGpuBlocklist,
        dataDir: context.experimental_paths.dataDir,
        tempDir: context.experimental_paths.tempDir,
        retainWorker: () => context.experimental_retainWorker(),
      });

      const screenshotDir = path.join(
        context.experimental_paths.tempDir,
        `shots-${sessionId}`,
      );
      await mkdir(screenshotDir, { recursive: true, mode: 0o700 });

      const handle: SessionHandle = { sessionId, screenshotDir };
      runtime.sessions.set(sessionId, handle);
      sessionToRuntime.set(sessionId, runtime);

      try {
        const res = await sendWorkerRpc(
          runtime,
          "createSession",
          { sessionId, screenshotDir, triggers },
          30_000,
        );
        return res as { url: string; title: string };
      } catch (err) {
        runtime.sessions.delete(sessionId);
        sessionToRuntime.delete(sessionId);
        await rm(screenshotDir, { recursive: true, force: true }).catch(() => {});
        if (runtime.sessions.size === 0) {
          await teardownRuntime(runtime);
        }
        throw err;
      }
    },

    async command({ sessionId, action, timeoutMs }) {
      const runtime = sessionToRuntime.get(sessionId);
      if (!runtime) {
        throw new Error("Session is not running on this host; open a new session.");
      }
      const res = await sendWorkerRpc(
        runtime,
        "command",
        { sessionId, action, timeoutMs },
        timeoutMs + 5000,
      );
      return res as ActionResult;
    },

    async controlState({ sessionId }) {
      const runtime = sessionToRuntime.get(sessionId);
      if (!runtime) throw new Error("Session is not running on this host.");
      return await sendWorkerRpc(runtime, "controlState", { sessionId }, 5000) as ControlState;
    },

    async setControlMode(input) {
      const runtime = sessionToRuntime.get(input.sessionId);
      if (!runtime) throw new Error("Session is not running on this host.");
      return await sendWorkerRpc(runtime, "setControlMode", input, 135_000) as ControlState;
    },

    async humanInput({ sessionId, action }) {
      const runtime = sessionToRuntime.get(sessionId);
      if (!runtime) {
        throw new Error("Session is not running on this host.");
      }
      const res = await sendWorkerRpc(
        runtime,
        "humanInput",
        { sessionId, action },
        45_000,
      );
      return res as { ok: boolean; url: string; title: string; copiedText?: string };
    },

    async preview({ sessionId, afterSequence, afterControlRevision, waitMs, size }) {
      const runtime = sessionToRuntime.get(sessionId);
      if (!runtime) {
        return { frame: null };
      }
      const res = await sendWorkerRpc(
        runtime,
        "preview",
        { sessionId, afterSequence, afterControlRevision, waitMs, size },
        waitMs + 5000,
      );
      return res as {
        control: ControlState;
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
    await Promise.allSettled([...runtimes.values()].map((rt) => teardownRuntime(rt)));
  },
});
