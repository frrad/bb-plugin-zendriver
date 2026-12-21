import {
  PluginCliError,
  cliCommand,
  defineCli,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  DIRECTIVE_NAME,
  appRpcContract,
  hostContract,
  profileNameSchema,
  sessionSchema,
  type AgentCommand,
  type ChallengeInfo,
  type ChallengeVendor,
  type SessionInfo,
} from "./src/contract.js";

const HARD_CAP_MS = 8 * 60 * 60 * 1000; // 8 hours
const PREVIEW_WAIT_MS = 4000;

// What to do when a navigation lands on an anti-bot interstitial.
const CHALLENGE_HINTS: Record<ChallengeVendor, string> = {
  kasada:
    "Kasada's server-side check refused to clear for this browser/IP, so the page body is empty. Reloading, waiting, or retrying in the same session usually does not help. Options: ask the user to expand the preview, click Take over, and complete the challenge; or open the session on another machine with `bb zendriver open --machine <name> --url <url>`.",
  cloudflare:
    "Cloudflare is verifying the browser. JS checks usually clear within a few seconds on their own; take a fresh snapshot. If a checkbox/Turnstile is shown, ask the user to Take over and click it.",
  perimeterx:
    "HUMAN (PerimeterX) press-and-hold challenge. It needs a real human: ask the user to expand the preview, click Take over, and press and hold the button, then Hand back.",
  datadome:
    "DataDome is blocking this browser/IP. Retrying in the same session usually does not help; try another profile (`--ephemeral`), another machine (`--machine`), or ask the user to Take over and solve the CAPTCHA if one is shown.",
  akamai:
    "Akamai Bot Manager denied the request. This is usually tied to the IP/profile reputation; try another profile or machine, or ask the user to Take over.",
  captcha:
    "The page is showing a CAPTCHA. Ask the user to expand the preview, click Take over, solve it, then click Hand back to agent.",
  unknown:
    "The site returned an error status with an empty body, which usually means a bot-protection block. Try another profile (`--ephemeral`), another machine (`--machine`), or ask the user to Take over.",
};

const storedSessionSchema = z
  .object({
    session: sessionSchema,
    lastUsed: z.number(),
  })
  .strict();

type StoredSession = z.infer<typeof storedSessionSchema>;

function keyFor(threadId: string, sessionId: string): string {
  return `sessions/${encodeURIComponent(threadId)}/${sessionId}`;
}

function previewDirectiveFor(sessionId: string): string {
  return `::${DIRECTIVE_NAME}{session="${sessionId}"}`;
}

function resolveThreadId(
  explicit: string | undefined,
  ctx: { threadId?: string },
): string {
  const id = explicit ?? ctx.threadId;
  if (!id) {
    throw new PluginCliError("Run from a BB thread or pass --thread <id>", {
      code: "thread_required",
    });
  }
  if (ctx.threadId && id !== ctx.threadId) {
    throw new PluginCliError(
      "CLI calls from a thread cannot access another thread's browser session",
      { code: "cross_thread" },
    );
  }
  return id;
}

export default async function zendriverPlugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    browserPath: {
      type: "string",
      label: "Google Chrome path (optional)",
      default: "",
    },
    defaultProfile: {
      type: "string",
      label: "Default persistent profile",
      default: "default",
      experimental_schema: profileNameSchema,
    },
    idleTimeoutMinutes: {
      type: "number",
      label: "Idle timeout (minutes)",
      default: 30,
      experimental_schema: z.number().int().min(5).max(240),
    },
    ignoreGpuBlocklist: {
      type: "boolean",
      label: "Ignore GPU blocklist (enables WebGL under Xvfb)",
      default: true,
    },
  });

  const host = bb.hosts.experimental_client({ contract: hostContract });
  const liveSessions = new Map<string, StoredSession>();
  const shutdown = new AbortController();

  async function save(rec: StoredSession): Promise<void> {
    await bb.storage.kv.set(keyFor(rec.session.threadId, rec.session.id), rec);
  }

  async function getOwned(
    threadId: string,
    sessionId: string,
  ): Promise<StoredSession> {
    const inMem = liveSessions.get(sessionId);
    if (inMem) {
      if (inMem.session.threadId !== threadId) {
        throw new Error("Session does not belong to this thread");
      }
      return inMem;
    }
    const raw = await bb.storage.kv.get(keyFor(threadId, sessionId));
    const parsed = storedSessionSchema.safeParse(raw);
    if (!parsed.success || parsed.data.session.threadId !== threadId) {
      throw new Error("Session not found or does not belong to this thread");
    }
    return parsed.data;
  }

  async function idleTimeoutMs(): Promise<number> {
    const cfg = await settings.get();
    return cfg.idleTimeoutMinutes * 60 * 1000;
  }

  async function touch(rec: StoredSession): Promise<void> {
    const now = Date.now();
    const idleMs = await idleTimeoutMs();
    rec.lastUsed = now;
    rec.session.expiresAt = Math.min(
      now + idleMs,
      rec.session.createdAt + HARD_CAP_MS,
    );
    await save(rec);
  }

  async function closeSession(
    rec: StoredSession,
    finalState: "stopped" | "closed" = "closed",
  ): Promise<SessionInfo> {
    liveSessions.delete(rec.session.id);
    rec.session.state = finalState;
    rec.session.controlMode = "agent";
    await save(rec);
    await host
      .call(
        "close",
        { sessionId: rec.session.id },
        { hostId: rec.session.hostId, signal: AbortSignal.timeout(10_000) },
      )
      .catch((err) => {
        bb.log.warn(
          `Failed closing Zendriver session ${rec.session.id} on host ${rec.session.hostId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    return rec.session;
  }

  async function resolveHostId(
    explicitMachine: string | undefined,
    threadId: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const hosts = await bb.sdk.hosts.list({ signal });
    if (explicitMachine && explicitMachine.trim() !== "") {
      const target = explicitMachine.trim();
      const byId = hosts.find((h) => h.id === target);
      if (byId) return byId.id;
      const byName = hosts.filter((h) => h.name === target);
      if (byName.length === 1) return byName[0].id;
      if (byName.length > 1) {
        throw new PluginCliError(
          `Machine name '${target}' is ambiguous; pass an exact host ID.`,
          { code: "ambiguous_machine" },
        );
      }
      throw new PluginCliError(`Machine '${target}' was not found.`, {
        code: "machine_not_found",
      });
    }

    // Default to the thread's environment host when invoked inside a thread
    try {
      const thread = await bb.sdk.threads.get({ threadId, signal });
      if (thread.environmentId) {
        const env = await bb.sdk.environments.get({
          environmentId: thread.environmentId,
          signal,
        });
        if (env.hostId) return env.hostId;
      }
    } catch {
      // fall through
    }

    if (hosts.length === 1) return hosts[0].id;
    throw new PluginCliError(
      "Could not infer browser host. Pass --machine <host-id-or-name>.",
      { code: "machine_required" },
    );
  }

  async function runAgentAction(
    threadId: string,
    sessionId: string,
    action: AgentCommand,
    timeoutMs: number,
    signal?: AbortSignal,
  ) {
    const rec = await getOwned(threadId, sessionId);
    if (
      rec.session.state !== "ready" ||
      Date.now() >= rec.session.expiresAt
    ) {
      throw new PluginCliError("Session is stopped or expired; open a new session.", {
        code: "session_unavailable",
        hint: "Run `bb zendriver open` to start a new session.",
      });
    }
    if (rec.session.controlMode === "human") {
      throw new PluginCliError(
        "Human takeover is currently active on this browser session.",
        {
          code: "human_control_active",
          hint: "Wait for the user to click 'Hand back' in the browser preview before continuing.",
        },
      );
    }

    await touch(rec);
    const result = await host.call(
      "command",
      { sessionId, action, timeoutMs },
      {
        hostId: rec.session.hostId,
        signal,
        timeoutMs: timeoutMs + 10_000,
      },
    );
    await touch(rec);
    return { ...result, hostId: rec.session.hostId };
  }

  // Cleanup any stale sessions left over from a previous server run
  bb.background.service("restart-cleanup", {
    async start() {
      const keys = await bb.storage.kv.list("sessions/");
      for (const key of keys) {
        const parsed = storedSessionSchema.safeParse(
          await bb.storage.kv.get(key),
        );
        if (parsed.success && parsed.data.session.state === "ready") {
          await closeSession(parsed.data, "closed");
        }
      }
    },
  });

  // Frontend RPC handlers
  bb.rpc.register(appRpcContract, {
    async preview({ threadId, sessionId, afterSequence, size }) {
      const rec = await getOwned(threadId, sessionId);
      if (
        rec.session.state !== "ready" ||
        Date.now() >= rec.session.expiresAt
      ) {
        return { session: rec.session, frame: null };
      }
      const { frame } = await host.call(
        "preview",
        {
          sessionId,
          afterSequence,
          waitMs: PREVIEW_WAIT_MS,
          size,
        },
        { hostId: rec.session.hostId, signal: shutdown.signal },
      );
      return { session: rec.session, frame };
    },

    async setControlMode({ threadId, sessionId, controlMode }) {
      const rec = await getOwned(threadId, sessionId);
      if (rec.session.state !== "ready") {
        throw new Error("Session is no longer active");
      }
      rec.session.controlMode = controlMode;
      await touch(rec);
      return rec.session;
    },

    async humanInput({ threadId, sessionId, action }) {
      const rec = await getOwned(threadId, sessionId);
      if (rec.session.state !== "ready") {
        throw new Error("Session is no longer active");
      }
      if (rec.session.controlMode !== "human") {
        throw new Error("Click 'Take over' before interacting with the browser.");
      }
      await touch(rec);
      return await host.call(
        "humanInput",
        { sessionId, action },
        { hostId: rec.session.hostId, signal: shutdown.signal },
      );
    },

    async close({ threadId, sessionId }) {
      const rec = await getOwned(threadId, sessionId);
      return await closeSession(rec, "closed");
    },
  });

  // Agent skill & live preview directive instruction
  bb.agents.configure(() => ({
    tools: [],
    skills: ["zendriver"],
    instructions: `When \`bb zendriver open\` returns a previewDirective, copy it into your next response exactly once as a standalone line before continuing. Do not wrap it in backticks or a code fence, and do not modify the session ID. It shows the user a passive live preview in chat with an optional Take over fallback.`,
  }));

  // CLI commands
  const sessionArg = {
    name: "session-id",
    description: "Session UUID returned by `bb zendriver open`",
    required: true,
  } as const;

  const threadOpt = {
    type: "string" as const,
    placeholder: "id",
    description: "Owning thread ID (defaults to current thread)",
  };

  const jsonOpt = {
    type: "boolean" as const,
    description: "Emit JSON output",
  };

  function describeChallenge(challenge: unknown): string | null {
    if (!challenge || typeof challenge !== "object") return null;
    const { vendor, status } = challenge as { vendor?: unknown; status?: unknown };
    if (typeof vendor !== "string") return null;
    const http = typeof status === "number" ? `HTTP ${status}` : "no content";
    const hint =
      CHALLENGE_HINTS[vendor as ChallengeVendor] ?? CHALLENGE_HINTS.unknown;
    return `[anti-bot challenge] ${vendor} (${http}). ${hint}`;
  }

  function formatOutput(data: unknown, asJson: boolean | undefined): string {
    if (asJson) return JSON.stringify(data);
    if (typeof data === "string") return data;
    const banner = describeChallenge((data as { challenge?: unknown })?.challenge);
    if (
      data &&
      typeof data === "object" &&
      "text" in data &&
      typeof (data as { text?: unknown }).text === "string"
    ) {
      return (banner ? `${banner}\n\n` : "") + (data as { text: string }).text;
    }
    return (banner ? `${banner}\n` : "") + JSON.stringify(data, null, 2);
  }

  bb.cli.register(
    defineCli({
      name: "zendriver",
      summary: "Stealth headed Google Chrome sessions via Zendriver + Xvfb",
      description:
        "Persistent-profile by default (--ephemeral for throwaway sessions). Runs headed Google Chrome inside Xvfb with accessibility snapshots and optional interactive takeover.",
      commands: {
        open: cliCommand({
          summary: "Open a new Zendriver Chrome session",
          options: {
            machine: {
              type: "string",
              placeholder: "name-or-id",
              description: "Host to run Chrome on (defaults to current thread's host)",
            },
            profile: {
              type: "string",
              placeholder: "name",
              description: "Named persistent profile (defaults to plugin setting 'default')",
            },
            ephemeral: {
              type: "boolean",
              description: "Use a throwaway profile deleted when the session closes",
            },
            url: {
              type: "string",
              placeholder: "https://...",
              description: "Optional initial URL to open",
            },
            thread: threadOpt,
            json: jsonOpt,
          },
          async run(input, ctx) {
            const threadId = resolveThreadId(input.options.thread, ctx);
            const cfg = await settings.get();
            const hostId = await resolveHostId(
              input.options.machine,
              threadId,
              ctx.signal,
            );
            const ephemeral = Boolean(input.options.ephemeral);
            const profile = ephemeral
              ? "ephemeral"
              : profileNameSchema.parse(
                  input.options.profile ?? cfg.defaultProfile,
                );

            const browserPath = cfg.browserPath.trim() || undefined;
            await host.call(
              "prepare",
              { browserPath },
              { hostId, signal: ctx.signal, timeoutMs: 180_000 },
            );

            const id = randomUUID();
            const now = Date.now();
            const idleMs = cfg.idleTimeoutMinutes * 60 * 1000;
            const session: SessionInfo = {
              id,
              threadId,
              hostId,
              profile,
              ephemeral,
              state: "ready",
              controlMode: "agent",
              createdAt: now,
              expiresAt: now + idleMs,
            };
            const rec: StoredSession = { session, lastUsed: now };

            await host.call(
              "open",
              {
                sessionId: id,
                profile,
                ephemeral,
                browserPath,
                useXvfb: true,
                ignoreGpuBlocklist: cfg.ignoreGpuBlocklist,
              },
              { hostId, signal: ctx.signal, timeoutMs: 45_000 },
            );

            liveSessions.set(id, rec);
            await save(rec);

            let url = "about:blank";
            let title = "";
            let challenge: ChallengeInfo | null = null;
            if (input.options.url) {
              const nav = await host.call(
                "command",
                {
                  sessionId: id,
                  action: { cmd: "goto", url: input.options.url },
                  timeoutMs: 30_000,
                },
                { hostId, signal: ctx.signal, timeoutMs: 45_000 },
              );
              url = nav.url;
              title = nav.title;
              challenge = nav.challenge ?? null;
            }

            const out = {
              ...session,
              url,
              title,
              ...(challenge ? { challenge } : {}),
              previewDirective: previewDirectiveFor(id),
            };
            if (challenge) {
              process.stderr.write(`${describeChallenge(challenge)}\n`);
            }
            return { exitCode: 0, stdout: JSON.stringify(out) };
          },
        }),

        list: cliCommand({
          summary: "List this thread's Zendriver browser sessions",
          options: { thread: threadOpt, json: jsonOpt },
          async run(input, ctx) {
            const threadId = resolveThreadId(input.options.thread, ctx);
            const keys = await bb.storage.kv.list(
              `sessions/${encodeURIComponent(threadId)}/`,
            );
            const items: SessionInfo[] = [];
            for (const key of keys.slice(-64)) {
              const parsed = storedSessionSchema.safeParse(
                await bb.storage.kv.get(key),
              );
              if (parsed.success) items.push(parsed.data.session);
            }
            return { exitCode: 0, stdout: JSON.stringify(items, null, input.options.json ? 0 : 2) };
          },
        }),

        goto: cliCommand({
          summary: "Navigate active tab to a URL",
          positionals: [
            sessionArg,
            { name: "url", description: "URL to navigate to", required: true },
          ],
          options: { thread: threadOpt, json: jsonOpt },
          async run(input, ctx) {
            const threadId = resolveThreadId(input.options.thread, ctx);
            const res = await runAgentAction(
              threadId,
              input.positionals["session-id"],
              { cmd: "goto", url: input.positionals.url },
              30_000,
              ctx.signal,
            );
            return { exitCode: 0, stdout: formatOutput(res, input.options.json) };
          },
        }),

        back: cliCommand({
          summary: "Navigate back in browser history",
          positionals: [sessionArg],
          options: { thread: threadOpt, json: jsonOpt },
          async run(input, ctx) {
            const threadId = resolveThreadId(input.options.thread, ctx);
            const res = await runAgentAction(
              threadId,
              input.positionals["session-id"],
              { cmd: "back" },
              20_000,
              ctx.signal,
            );
            return { exitCode: 0, stdout: formatOutput(res, input.options.json) };
          },
        }),

        forward: cliCommand({
          summary: "Navigate forward in browser history",
          positionals: [sessionArg],
          options: { thread: threadOpt, json: jsonOpt },
          async run(input, ctx) {
            const threadId = resolveThreadId(input.options.thread, ctx);
            const res = await runAgentAction(
              threadId,
              input.positionals["session-id"],
              { cmd: "forward" },
              20_000,
              ctx.signal,
            );
            return { exitCode: 0, stdout: formatOutput(res, input.options.json) };
          },
        }),

        reload: cliCommand({
          summary: "Reload the active tab",
          positionals: [sessionArg],
          options: { thread: threadOpt, json: jsonOpt },
          async run(input, ctx) {
            const threadId = resolveThreadId(input.options.thread, ctx);
            const res = await runAgentAction(
              threadId,
              input.positionals["session-id"],
              { cmd: "reload" },
              30_000,
              ctx.signal,
            );
            return { exitCode: 0, stdout: formatOutput(res, input.options.json) };
          },
        }),

        snapshot: cliCommand({
          summary: "Capture a compact accessibility tree with element refs (e1, e2, ...)",
          positionals: [sessionArg],
          options: {
            "max-nodes": {
              type: "integer",
              min: 20,
              max: 2000,
              default: 400,
              description: "Maximum accessibility nodes to return",
            },
            thread: threadOpt,
            json: jsonOpt,
          },
          async run(input, ctx) {
            const threadId = resolveThreadId(input.options.thread, ctx);
            const res = await runAgentAction(
              threadId,
              input.positionals["session-id"],
              { cmd: "snapshot", maxNodes: input.options["max-nodes"] },
              30_000,
              ctx.signal,
            );
            return { exitCode: 0, stdout: formatOutput(res, input.options.json) };
          },
        }),

        click: cliCommand({
          summary: "Click an element by snapshot ref (e1), --selector, --text, or --x/--y",
          positionals: [
            sessionArg,
            {
              name: "ref",
              description: "Optional snapshot ref (e.g. e3)",
              required: false,
            },
          ],
          options: {
            selector: { type: "string", description: "CSS selector to click" },
            text: { type: "string", description: "Visible text to find and click" },
            x: { type: "integer", min: 0, max: 4096, description: "Viewport X coordinate" },
            y: { type: "integer", min: 0, max: 4096, description: "Viewport Y coordinate" },
            thread: threadOpt,
            json: jsonOpt,
          },
          async run(input, ctx) {
            const threadId = resolveThreadId(input.options.thread, ctx);
            const res = await runAgentAction(
              threadId,
              input.positionals["session-id"],
              {
                cmd: "click",
                ...(input.positionals.ref ? { ref: input.positionals.ref } : {}),
                ...(input.options.selector ? { selector: input.options.selector } : {}),
                ...(input.options.text ? { text: input.options.text } : {}),
                ...(input.options.x !== undefined ? { x: input.options.x } : {}),
                ...(input.options.y !== undefined ? { y: input.options.y } : {}),
              },
              30_000,
              ctx.signal,
            );
            return { exitCode: 0, stdout: formatOutput(res, input.options.json) };
          },
        }),

        type: cliCommand({
          summary: "Type text into the focused element or a targeted ref/selector",
          positionals: [
            sessionArg,
            { name: "text", description: "Text to type", required: true },
          ],
          options: {
            ref: { type: "string", description: "Snapshot ref to focus first (e.g. e1)" },
            selector: { type: "string", description: "CSS selector to focus first" },
            clear: { type: "boolean", description: "Select-all and clear before typing" },
            submit: { type: "boolean", description: "Press Enter after typing" },
            instant: {
              type: "boolean",
              description: "Insert text in one shot via CDP insertText instead of realistic keystrokes",
            },
            thread: threadOpt,
            json: jsonOpt,
          },
          async run(input, ctx) {
            const threadId = resolveThreadId(input.options.thread, ctx);
            const text = input.positionals.text;
            const instant = Boolean(input.options.instant);
            const timeoutMs = instant
              ? 30_000
              : Math.min(120_000, Math.max(30_000, text.length * 250 + 10_000));
            const res = await runAgentAction(
              threadId,
              input.positionals["session-id"],
              {
                cmd: "type",
                text,
                ...(input.options.ref ? { ref: input.options.ref } : {}),
                ...(input.options.selector ? { selector: input.options.selector } : {}),
                clear: Boolean(input.options.clear),
                submit: Boolean(input.options.submit),
                instant,
              },
              timeoutMs,
              ctx.signal,
            );
            return { exitCode: 0, stdout: formatOutput(res, input.options.json) };
          },
        }),

        press: cliCommand({
          summary: "Press a keyboard key (Enter, Tab, Escape, Backspace, ArrowDown, ...)",
          positionals: [
            sessionArg,
            { name: "key", description: "Key name", required: true },
          ],
          options: { thread: threadOpt, json: jsonOpt },
          async run(input, ctx) {
            const threadId = resolveThreadId(input.options.thread, ctx);
            const res = await runAgentAction(
              threadId,
              input.positionals["session-id"],
              { cmd: "press", key: input.positionals.key },
              20_000,
              ctx.signal,
            );
            return { exitCode: 0, stdout: formatOutput(res, input.options.json) };
          },
        }),

        scroll: cliCommand({
          summary: "Scroll the active page",
          positionals: [sessionArg],
          options: {
            direction: {
              type: "enum",
              values: ["up", "down", "left", "right"],
              default: "down",
              description: "Scroll direction",
            },
            amount: {
              type: "integer",
              min: 50,
              max: 4000,
              default: 500,
              description: "Scroll pixels",
            },
            thread: threadOpt,
            json: jsonOpt,
          },
          async run(input, ctx) {
            const threadId = resolveThreadId(input.options.thread, ctx);
            const res = await runAgentAction(
              threadId,
              input.positionals["session-id"],
              {
                cmd: "scroll",
                direction: input.options.direction,
                amount: input.options.amount,
              },
              20_000,
              ctx.signal,
            );
            return { exitCode: 0, stdout: formatOutput(res, input.options.json) };
          },
        }),

        wait: cliCommand({
          summary: "Wait for a short duration while the page settles",
          positionals: [sessionArg],
          options: {
            ms: {
              type: "integer",
              min: 50,
              max: 30_000,
              default: 1000,
              description: "Duration in milliseconds",
            },
            thread: threadOpt,
            json: jsonOpt,
          },
          async run(input, ctx) {
            const threadId = resolveThreadId(input.options.thread, ctx);
            const res = await runAgentAction(
              threadId,
              input.positionals["session-id"],
              { cmd: "wait", ms: input.options.ms },
              input.options.ms + 5000,
              ctx.signal,
            );
            return { exitCode: 0, stdout: formatOutput(res, input.options.json) };
          },
        }),

        eval: cliCommand({
          summary: "Evaluate a JavaScript expression in the active page",
          positionals: [
            sessionArg,
            { name: "expression", description: "JS expression", required: true },
          ],
          options: { thread: threadOpt, json: jsonOpt },
          async run(input, ctx) {
            const threadId = resolveThreadId(input.options.thread, ctx);
            const res = await runAgentAction(
              threadId,
              input.positionals["session-id"],
              { cmd: "eval", expression: input.positionals.expression },
              30_000,
              ctx.signal,
            );
            return { exitCode: 0, stdout: formatOutput(res, input.options.json) };
          },
        }),

        screenshot: cliCommand({
          summary: "Save a JPEG screenshot in session temp storage and return its host path",
          positionals: [sessionArg],
          options: {
            quality: {
              type: "integer",
              min: 20,
              max: 95,
              default: 75,
              description: "JPEG quality (20-95)",
            },
            thread: threadOpt,
            json: jsonOpt,
          },
          async run(input, ctx) {
            const threadId = resolveThreadId(input.options.thread, ctx);
            const res = await runAgentAction(
              threadId,
              input.positionals["session-id"],
              { cmd: "screenshot", quality: input.options.quality, maxEdge: 1280 },
              30_000,
              ctx.signal,
            );
            return { exitCode: 0, stdout: JSON.stringify(res) };
          },
        }),

        tabs: cliCommand({
          summary: "List open browser tabs",
          positionals: [sessionArg],
          options: { thread: threadOpt, json: jsonOpt },
          async run(input, ctx) {
            const threadId = resolveThreadId(input.options.thread, ctx);
            const res = await runAgentAction(
              threadId,
              input.positionals["session-id"],
              { cmd: "tabs" },
              20_000,
              ctx.signal,
            );
            return { exitCode: 0, stdout: formatOutput(res, input.options.json) };
          },
        }),

        "new-tab": cliCommand({
          summary: "Open a new browser tab and switch to it",
          positionals: [sessionArg],
          options: {
            url: {
              type: "string",
              default: "about:blank",
              description: "URL to open in the new tab",
            },
            thread: threadOpt,
            json: jsonOpt,
          },
          async run(input, ctx) {
            const threadId = resolveThreadId(input.options.thread, ctx);
            const res = await runAgentAction(
              threadId,
              input.positionals["session-id"],
              { cmd: "new_tab", url: input.options.url },
              30_000,
              ctx.signal,
            );
            return { exitCode: 0, stdout: formatOutput(res, input.options.json) };
          },
        }),

        "switch-tab": cliCommand({
          summary: "Switch active tab by 0-based index",
          positionals: [
            sessionArg,
            { name: "index", description: "Tab index from `bb zendriver tabs`", required: true },
          ],
          options: { thread: threadOpt, json: jsonOpt },
          async run(input, ctx) {
            const threadId = resolveThreadId(input.options.thread, ctx);
            const idx = Number.parseInt(input.positionals.index, 10);
            if (!Number.isInteger(idx) || idx < 0) {
              throw new PluginCliError("Tab index must be a non-negative integer", {
                code: "invalid_index",
              });
            }
            const res = await runAgentAction(
              threadId,
              input.positionals["session-id"],
              { cmd: "switch_tab", index: idx },
              20_000,
              ctx.signal,
            );
            return { exitCode: 0, stdout: formatOutput(res, input.options.json) };
          },
        }),

        close: cliCommand({
          summary: "Close the browser session and clean up Xvfb/temp files",
          positionals: [sessionArg],
          options: { thread: threadOpt, json: jsonOpt },
          async run(input, ctx) {
            const threadId = resolveThreadId(input.options.thread, ctx);
            const rec = await getOwned(threadId, input.positionals["session-id"]);
            const closed = await closeSession(rec, "closed");
            return { exitCode: 0, stdout: JSON.stringify(closed) };
          },
        }),
      },
    }),
  );

  // Thread lifecycle cleanup
  for (const ev of ["thread.archived", "thread.deleted", "thread.failed"] as const) {
    bb.events.on(ev, async ({ thread }) => {
      const toClose = [...liveSessions.values()].filter(
        (r) => r.session.threadId === thread.id,
      );
      await Promise.allSettled(toClose.map((r) => closeSession(r, "closed")));
    });
  }

  // Idle & hard-cap expiry sweep
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const rec of liveSessions.values()) {
      if (now >= rec.session.expiresAt) {
        void closeSession(rec, "closed");
      }
    }
  }, 5000);
  sweep.unref();

  host.experimental_onWorkerExit(async ({ hostId }) => {
    const affected = [...liveSessions.values()].filter(
      (r) => r.session.hostId === hostId,
    );
    await Promise.allSettled(affected.map((r) => closeSession(r, "stopped")));
  });

  bb.onDispose(async () => {
    shutdown.abort();
    clearInterval(sweep);
    await Promise.allSettled(
      [...liveSessions.values()].map((r) => closeSession(r, "closed")),
    );
  });
}

export type { appRpcContract };
